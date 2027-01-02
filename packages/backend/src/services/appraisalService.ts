import { prisma } from '../lib/prisma';
import { awardCappedXp, XP_AWARDS } from './xpService';
import { organizerIdsRunBy } from '../utils/saleStaffAccess';
import { createNotification } from '../lib/notificationService';
import { publicShopperLabel } from '../utils/publicDisplayName';

/**
 * Appraisal Service — Feature #54: Crowdsourced Appraisal API
 * Manages appraisal requests, community responses, and consensus calculation
 */

export interface CreateRequestInput {
  itemTitle: string;
  itemDescription?: string;
  itemCategory?: string;
}

export interface SubmitResponseInput {
  estimatedLow: number;
  estimatedHigh: number;
  expertise?: string;
  reasoning: string;
}

/**
 * Create a new appraisal request
 * Sets expiry to 30 days from now
 */
export const createRequest = async (
  submitterId: string,
  data: CreateRequestInput
) => {
  try {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    const request = await prisma.appraisalRequest.create({
      data: {
        submittedByUserId: submitterId,
        itemTitle: data.itemTitle,
        itemDescription: data.itemDescription,
        itemCategory: data.itemCategory,
        status: 'PENDING',
        expiresAt,
      },
    });

    return request;
  } catch (error) {
    console.error('[AppraisalService] Failed to create request:', error);
    throw error;
  }
};

/**
 * Add a photo URL to an appraisal request
 */
export const addPhotoUrl = async (
  requestId: string,
  cloudinaryUrl: string
) => {
  try {
    const photo = await prisma.appraisalPhoto.create({
      data: {
        requestId,
        cloudinaryUrl,
      },
    });

    return photo;
  } catch (error) {
    console.error('[AppraisalService] Failed to add photo:', error);
    throw error;
  }
};

/** Thrown when someone answers a request of their own, or of the organizer team they are on. */
export class OwnAppraisalError extends Error {
  constructor() {
    super('This is a request from you or your team, so someone else has to value it.');
  }
}

/**
 * Of these members, the ones who may not value this member's request: the member, and everyone who runs the same
 * organizer's sales. Throws on a database error.
 */
async function appraisersOnTheSameSide(requesterId: string, memberIds: string[]): Promise<Set<string>> {
  const requesterRuns = await organizerIdsRunBy(requesterId);
  const same = new Set<string>();
  for (const id of new Set(memberIds)) {
    if (id === requesterId || (requesterRuns.size > 0 && [...(await organizerIdsRunBy(id))].some((run) => requesterRuns.has(run)))) same.add(id);
  }
  return same;
}

/**
 * Submit a community response to an appraisal request
 * One response per user per request (enforced by DB unique constraint). Never by the requester or their own team.
 */
export const submitResponse = async (
  requestId: string,
  responderId: string,
  data: SubmitResponseInput
) => {
  try {
    // Validate reasoning length
    if (!data.reasoning || data.reasoning.length < 50) {
      throw new Error('Reasoning must be at least 50 characters');
    }

    // Validate price range
    if (data.estimatedLow < 0 || data.estimatedHigh < 0) {
      throw new Error('Estimated prices must be non-negative');
    }

    if (data.estimatedLow > data.estimatedHigh) {
      throw new Error('Estimated low cannot exceed estimated high');
    }

    const request = await prisma.appraisalRequest.findUnique({ where: { id: requestId }, select: { submittedByUserId: true } });
    if (!request) throw new Error('Appraisal request not found');
    if ((await appraisersOnTheSameSide(request.submittedByUserId, [responderId])).size > 0) throw new OwnAppraisalError();

    const response = await prisma.appraisalResponse.create({
      data: {
        requestId,
        responderId,
        estimatedLow: data.estimatedLow,
        estimatedHigh: data.estimatedHigh,
        confidence: 'COMMUNITY',
        expertise: data.expertise,
        reasoning: data.reasoning,
      },
    });

    return response;
  } catch (error) {
    console.error('[AppraisalService] Failed to submit response:', error);
    throw error;
  }
};

/**
 * Calculate consensus from community responses
 * Triggers when request has ≥5 responses
 * Median = (sum of all lows + sum of all highs) / (2 * count)
 * Confidence = min(((responseCount - 5) * 5), 100)
 *
 * P0 SECURITY FIX: Award 20 XP to each responder, at most DAILY_XP_CAPS.APPRAISAL_SELECTED a day (UTC) and
 * MONTHLY_XP_CAPS.APPRAISAL_SELECTED a month. Asking costs XP, but XP spent still counts toward the asker's rank: without a
 * monthly limit a group answering each other's requests would turn it into rank progress for all of them.
 * Answers from the requester or their own team count for nothing: not toward the 5, the estimate or the XP.
 */
export const calculateConsensus = async (requestId: string) => {
  try {
    const request = await prisma.appraisalRequest.findUnique({ where: { id: requestId }, select: { submittedByUserId: true } });
    if (!request) return null;

    // Fetch all responses for this request
    const everyResponse = await prisma.appraisalResponse.findMany({
      where: { requestId },
    });
    const ownSide = await appraisersOnTheSameSide(request.submittedByUserId, everyResponse.map((r) => r.responderId));
    const responses = everyResponse.filter((r) => !ownSide.has(r.responderId));

    if (responses.length < 5) {
      console.log(
        `[AppraisalService] Request ${requestId} has only ${responses.length} responses, skipping consensus`
      );
      return null;
    }

    // Calculate median
    const totalLow = responses.reduce((sum, r) => sum + r.estimatedLow, 0);
    const totalHigh = responses.reduce((sum, r) => sum + r.estimatedHigh, 0);
    const finalLow = Math.round(totalLow / responses.length);
    const finalHigh = Math.round(totalHigh / responses.length);

    // Calculate confidence score
    const confidenceScore = Math.min((responses.length - 5) * 5, 100);

    // Create consensus record
    const consensus = await prisma.appraisalConsensus.create({
      data: {
        requestId,
        finalLow,
        finalHigh,
        confidenceScore,
        methodology: 'COMMUNITY_CONSENSUS',
        responseCount: responses.length,
      },
    });

    // Update request status to COMPLETED
    const completedRequest = await prisma.appraisalRequest.update({
      where: { id: requestId },
      data: { status: 'COMPLETED' },
      select: { submittedByUserId: true, itemTitle: true },
    });

    // Tell the requester their estimate is ready, so they don't have to keep
    // checking back. Reached exactly once per request: AppraisalConsensus.requestId
    // is @unique, so the create() above throws (and this code is never reached) on
    // any later call for a request that already has a consensus record.
    createNotification({
      userId: completedRequest.submittedByUserId,
      type: 'appraisal_ready',
      title: 'Your community appraisal is ready',
      body: `The community estimated "${completedRequest.itemTitle}" at $${(finalLow / 100).toFixed(2)}–$${(finalHigh / 100).toFixed(2)}, based on ${responses.length} responses.`,
      link: '/shopper/appraisals',
      sendEmail: true,
      emailSubject: `Your appraisal for "${completedRequest.itemTitle}" is ready`,
      channel: 'OPERATIONAL',
    }).catch((err) =>
      console.error(`[AppraisalService] Failed to notify requester for request ${requestId}:`, err)
    );

    // Award XP to each responder, inside the daily and the monthly limit. One that fails never stops the others.
    const awardedResponders: string[] = [];
    const cappedResponders: string[] = [];
    for (const { responderId } of responses) {
      const award = await awardCappedXp(responderId, 'APPRAISAL_SELECTED', XP_AWARDS.APPRAISAL_SELECTED, {
        description: `Appraisal response selected in consensus for request ${requestId}`,
      });
      (award ? awardedResponders : cappedResponders).push(responderId);
    }

    console.log(
      `[AppraisalService] Consensus calculated for request ${requestId}: $${finalLow}–$${finalHigh}, confidence ${confidenceScore}%. XP awarded to ${awardedResponders.length} responders${cappedResponders.length > 0 ? `, ${cappedResponders.length} not paid (limit reached or account on hold)` : ''}.`
    );

    return consensus;
  } catch (error) {
    console.error('[AppraisalService] Failed to calculate consensus:', error);
    throw error;
  }
};

/**
 * Fetch a full appraisal request with photos, responses, and consensus
 */
export const getRequest = async (requestId: string) => {
  try {
    const request = await prisma.appraisalRequest.findUnique({
      where: { id: requestId },
      include: {
        photos: true,
        communityResponses: {
          include: {
            responder: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        consensus: true,
        aiAppraisalRequest: {
          select: {
            id: true,
            paymentStatus: true,
            completedAt: true,
          },
        },
      },
    });

    return request;
  } catch (error) {
    console.error('[AppraisalService] Failed to fetch request:', error);
    throw error;
  }
};

/**
 * A request as the appraisal lists show it: how many estimates it has, its photos as plain addresses, and the range of the
 * consensus under the names the pages read. The original fields stay.
 */
const forList = <
  T extends { photos: { cloudinaryUrl: string }[]; communityResponses: unknown[]; consensus?: { finalLow: number; finalHigh: number } | null },
>(request: T) => ({
  ...request,
  responseCount: request.communityResponses.length,
  photoUrls: request.photos.map((photo) => photo.cloudinaryUrl),
  ...(request.consensus
    ? { consensus: { ...request.consensus, estimatedLow: request.consensus.finalLow, estimatedHigh: request.consensus.finalHigh } }
    : {}),
});

/**
 * Get all appraisal requests submitted by a user (with pagination)
 */
export const getRequestsBySubmitter = async (
  userId: string,
  limit: number = 20,
  offset: number = 0
) => {
  try {
    const [requests, total] = await Promise.all([
      prisma.appraisalRequest.findMany({
        where: { submittedByUserId: userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        include: {
          photos: { select: { cloudinaryUrl: true } },
          consensus: {
            select: {
              finalLow: true,
              finalHigh: true,
              confidenceScore: true,
            },
          },
          communityResponses: {
            select: { id: true },
          },
        },
      }),
      prisma.appraisalRequest.count({
        where: { submittedByUserId: userId },
      }),
    ]);

    return { requests: requests.map(forList), total };
  } catch (error) {
    console.error(
      '[AppraisalService] Failed to fetch requests by submitter:',
      error
    );
    throw error;
  }
};

/**
 * Get open appraisal requests for the community (public feed)
 * Returns PENDING or IN_REVIEW requests for community appraisers
 */
export const getOpenRequests = async (limit: number = 20, offset: number = 0) => {
  try {
    const [requests, total] = await Promise.all([
      prisma.appraisalRequest.findMany({
        where: {
          status: {
            in: ['PENDING', 'IN_REVIEW'],
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        include: {
          photos: { select: { cloudinaryUrl: true }, take: 1 },
          submittedBy: {
            select: { name: true, notificationPrefs: true },
          },
          communityResponses: {
            select: { id: true },
          },
        },
      }),
      prisma.appraisalRequest.count({
        where: {
          status: {
            in: ['PENDING', 'IN_REVIEW'],
          },
        },
      }),
    ]);

    // Community feed: the submitter is shown by the shared public-name rule, without the account id.
    const publicRequests = requests.map(({ submittedByUserId, submittedBy, ...request }) => ({
      ...forList(request),
      submittedBy: { name: publicShopperLabel(submittedBy?.name, submittedBy?.notificationPrefs) },
    }));

    return { requests: publicRequests, total };
  } catch (error) {
    console.error('[AppraisalService] Failed to fetch open requests:', error);
    throw error;
  }
};

/**
 * Vote on a community response (helpful/not helpful)
 */
export const voteOnResponse = async (
  responseId: string,
  helpful: boolean
) => {
  try {
    const response = await prisma.appraisalResponse.findUnique({
      where: { id: responseId },
    });

    if (!response) {
      throw new Error('Response not found');
    }

    const updated = await prisma.appraisalResponse.update({
      where: { id: responseId },
      data: {
        helpfulVotes: helpful ? response.helpfulVotes + 1 : response.helpfulVotes,
        notHelpfulVotes: !helpful
          ? response.notHelpfulVotes + 1
          : response.notHelpfulVotes,
      },
    });

    return {
      helpfulVotes: updated.helpfulVotes,
      notHelpfulVotes: updated.notHelpfulVotes,
    };
  } catch (error) {
    console.error('[AppraisalService] Failed to vote on response:', error);
    throw error;
  }
};
