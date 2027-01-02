/**
 * Team Members Management Page
 *
 * TEAMS organizers can manage workspace team members:
 * - View all members with contact info, role, department
 * - Manage member role (ADMIN/MANAGER/MEMBER/VIEWER)
 * - Update availability schedule (Mon-Sun with start/end times)
 * - View performance snapshots (items sold, revenue, tasks)
 * - Coverage gap alerts for upcoming sales
 * - Remove members (workspace owner only)
 * - Give and remove register access, one control per person (owner only)
 * - Tier upgrade wall for non-TEAMS organizers
 *
 * Role descriptions:
 *   ADMIN    — Can manage team settings, invite members, and configure permissions
 *   MANAGER  — Can assign tasks, approve work, and view analytics
 *   MEMBER   — Can view inventory, process sales, and communicate with the team
 *   VIEWER   — Read-only access for accountants, estate executors, or family members
 */

import React, { useState, useMemo } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { ChevronDown, ChevronUp, Phone, Mail, Trash2, AlertTriangle, CheckCircle2, XCircle, Clock } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { useToast } from '../../components/ToastContext';
import ConfirmDialog from '../../components/ConfirmDialog';
import { useOrganizerTier } from '../../hooks/useOrganizerTier';
import { useMyWorkspace, useInviteMember, useSentWorkspaceInvites, useCancelWorkspaceInvite, useRemoveWorkspaceMember, type SentInvite } from '../../hooks/useWorkspace';
import {
  useStaffList,
  useUpdateStaffProfile,
  useUpdateAvailability,
  useCoverageGaps,
  useRemoveStaffMember,
  useStaffPerformance,
  type StaffMember,
} from '../../hooks/useStaff';
import Skeleton from '../../components/Skeleton';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_LABELS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const MEMBER_ROLES = [
  { value: 'ADMIN', label: 'Admin', description: 'Can manage team settings, invite members, and configure permissions' },
  { value: 'MANAGER', label: 'Manager', description: 'Can assign tasks, approve work, and view analytics' },
  { value: 'MEMBER', label: 'Member', description: 'Can view inventory, process sales, and communicate with the team' },
  { value: 'VIEWER', label: 'Viewer', description: 'Read-only access for accountants, estate executors, or family members' },
];

const INVITE_ROLES = [
  { value: 'MEMBER', label: 'Member', description: 'Can view inventory, process sales, and chat' },
  { value: 'ADMIN', label: 'Admin', description: 'Full team management access' },
  { value: 'MANAGER', label: 'Manager', description: 'Can assign tasks and approve work' },
  { value: 'VIEWER', label: 'Viewer', description: 'Read-only for accountants, executors, or family' },
];

/**
 * Register access (2026-07-28)
 *
 * The register at /organizer/hubs/[hubId]/cart only opens for the market owner
 * and for team members the owner has switched on here. Backend:
 * GET/POST/DELETE /api/workspaces/:workspaceId/register-access (routes/staff.ts).
 */
interface RegisterAccessRow {
  workspaceMemberId: string | null;
  name: string;
  email: string | null;
  workspaceRole: string;
  accepted: boolean;
  isOwner: boolean;
  canWorkRegister: boolean;
  teamMemberId: string | null;
}

interface RegisterAccessResponse {
  workspaceId: string;
  ownerId: string;
  members: RegisterAccessRow[];
}

const useRegisterAccess = (workspaceId?: string) => {
  return useQuery<RegisterAccessResponse>({
    queryKey: ['register-access', workspaceId],
    queryFn: async () => {
      const response = await api.get(`/workspaces/${workspaceId}/register-access`);
      return response.data;
    },
    enabled: !!workspaceId,
  });
};

const useSetRegisterAccess = (workspaceId?: string) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ workspaceMemberId, allow }: { workspaceMemberId: string; allow: boolean }) => {
      if (!workspaceId) throw new Error('Missing workspaceId');
      const url = `/workspaces/${workspaceId}/register-access/${workspaceMemberId}`;
      const response = allow ? await api.post(url) : await api.delete(url);
      return response.data;
    },
    onSuccess: () => {
      // Granting creates the TeamMember row, so the staff list below changes too.
      queryClient.invalidateQueries({ queryKey: ['register-access', workspaceId] });
      queryClient.invalidateQueries({ queryKey: ['staff-list', workspaceId] });
    },
  });
};

interface ExpandedState {
  [staffId: string]: boolean;
}

interface EditState {
  [staffId: string]: {
    role?: string;
    department?: string;
    primaryPhone?: string;
  };
}

interface AvailabilityEditState {
  [staffId: string]: {
    [dayKey: string]: { start?: string; end?: string };
  };
}

const ROLE_COLORS: Record<string, string> = {
  ADMIN: 'bg-red-100 dark:bg-red-900/30 text-red-800 dark:text-red-200',
  MANAGER: 'bg-purple-100 dark:bg-purple-900/30 text-purple-800 dark:text-purple-200',
  MEMBER: 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200',
  VIEWER: 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200',
  STAFF: 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200', // backward compat
};

const OrganizerMembersPage = () => {
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const { tier } = useOrganizerTier();

  // Form state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'ADMIN' | 'MANAGER' | 'MEMBER' | 'VIEWER'>('MEMBER');

  // Expansion and editing states
  const [expandedCards, setExpandedCards] = useState<ExpandedState>({});
  const [editingProfile, setEditingProfile] = useState<EditState>({});
  const [editingAvailability, setEditingAvailability] = useState<AvailabilityEditState>({});
  const [removingStaffId, setRemovingStaffId] = useState<string | null>(null);
  // Confirm dialog state
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  const [staffToRemove, setStaffToRemove] = useState<string | null>(null);
  // Register access state
  const [pendingRegisterMemberId, setPendingRegisterMemberId] = useState<string | null>(null);
  const [registerToRemove, setRegisterToRemove] = useState<RegisterAccessRow | null>(null);

  // Workspace & staff queries
  const { data: workspace, isLoading: workspaceLoading } = useMyWorkspace();
  const workspaceId = workspace?.id;
  const { data: staffList, isLoading: staffLoading, isError: staffError } = useStaffList(workspaceId);
  const { data: coverageGaps, isLoading: gapsLoading } = useCoverageGaps(workspaceId);

  // Mutations
  const inviteMutation = useInviteMember();
  // Invites this workspace's owner/admin has SENT (separate from the staff/member
  // list, since a TeamMember row only exists once an invite is ACCEPTED -- see
  // staffService.getStaffMembers). Only meaningful for the owner, who is the only
  // one shown the invite form below.
  const { data: sentInvites, isLoading: sentInvitesLoading } = useSentWorkspaceInvites({
    enabled: !!workspaceId && workspace?.ownerUserId === user?.id,
  });
  const cancelInviteMutation = useCancelWorkspaceInvite();
  const [inviteToCancel, setInviteToCancel] = useState<SentInvite | null>(null);
  // For people on the team without register access: they have no staff card below, so they are removed from their row.
  const removeWorkspaceMemberMutation = useRemoveWorkspaceMember();
  const [memberToRemove, setMemberToRemove] = useState<RegisterAccessRow | null>(null);
  const updateProfileMutation = useUpdateStaffProfile(workspaceId);
  const updateAvailabilityMutation = useUpdateAvailability(workspaceId);
  const removeStaffMutation = useRemoveStaffMember(workspaceId);
  const {
    data: registerAccess,
    isLoading: registerAccessLoading,
    isError: registerAccessError,
    refetch: refetchRegisterAccess,
  } = useRegisterAccess(workspaceId);
  const setRegisterAccessMutation = useSetRegisterAccess(workspaceId);

  const needsLogin = !user || (!user.roles?.includes('ORGANIZER') && !workspace);
  useRedirectWhen(!authLoading && !workspaceLoading && needsLogin, '/login');

  if (authLoading || workspaceLoading) return null;
  if (needsLogin) return null;

  // Non-TEAMS: show tier upgrade wall (skip if the user belongs to any workspace —
  // workspace membership means a TEAMS-tier owner invited them; gating on the
  // logged-in user's OWN personal tier here was the S-STAFF-DEADEND root cause,
  // since staff/members are never given the ORGANIZER role or a TEAMS tier of
  // their own. Root-caused 2026-07-29, Row 12.)
  if (tier !== 'TEAMS' && !workspace) {
    return (
      <>
        <Head>
          <title>Team Members - FindA.Sale</title>
          <meta name="description" content="Upgrade to TEAMS to manage your team members" />
        </Head>
        <div className="min-h-screen bg-gradient-to-b from-warm-50 to-white dark:from-gray-900 dark:to-gray-800 flex items-center justify-center px-4">
          <div className="text-center max-w-md">
            <div className="text-6xl mb-6">👥</div>
            <h1 className="text-4xl font-bold text-warm-900 dark:text-gray-100 mb-4">
              Team Members
            </h1>
            <p className="text-lg text-warm-700 dark:text-gray-400 mb-8">
              Upgrade to TEAMS to manage member roles, availability, and performance.
            </p>
            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-6 mb-8">
              <p className="text-sm text-blue-800 dark:text-blue-200 mb-4">
                <strong>TEAMS feature</strong>. Full team management with scheduling and performance tracking
              </p>
              <p className="text-xs text-blue-700 dark:text-blue-300">
                Current tier: <strong>{tier}</strong>
              </p>
            </div>
            <Link
              href="/pricing"
              className="inline-block px-8 py-3 bg-blue-600 text-white font-semibold rounded-lg hover:bg-blue-700 transition"
            >
              Upgrade to TEAMS
            </Link>
          </div>
        </div>
      </>
    );
  }

  // TEAMS tier: show member management
  const isOwner = workspace?.ownerUserId === user?.id;
  const members = staffList || [];

  // Register access rows. The owner is always present in this list (the backend
  // adds them even when they have no WorkspaceMember row), so "only me" is
  // length <= 1, not length === 0.
  const registerRows = registerAccess?.members || [];
  const otherRegisterRows = registerRows.filter((r) => !r.isOwner);
  const someoneElseHasAccess = otherRegisterRows.some((r) => r.canWorkRegister);

  // Normalize STAFF → MEMBER for display
  const displayRole = (role: string) => role === 'STAFF' ? 'MEMBER' : role;

  const handleToggleExpand = (staffId: string) => {
    setExpandedCards((prev) => ({
      ...prev,
      [staffId]: !prev[staffId],
    }));
    // Clear editing state when collapsing
    if (expandedCards[staffId]) {
      setEditingProfile((prev) => {
        const next = { ...prev };
        delete next[staffId];
        return next;
      });
      setEditingAvailability((prev) => {
        const next = { ...prev };
        delete next[staffId];
        return next;
      });
    }
  };

  const handleInviteMember = async () => {
    if (!inviteEmail.trim()) {
      showToast('Email is required', 'error');
      return;
    }
    if (!workspace) {
      showToast('Workspace not found', 'error');
      return;
    }
    try {
      await inviteMutation.mutateAsync({ email: inviteEmail.trim(), role: inviteRole });
      setInviteEmail('');
      showToast('Invitation sent', 'success');
    } catch (error: any) {
      const errMsg = error.response?.data?.message || error.message || 'Failed to send invite';
      showToast(errMsg, 'error');
    }
  };

  const handleUpdateProfile = async (staffId: string) => {
    const edits = editingProfile[staffId];
    if (!edits) return;
    try {
      await updateProfileMutation.mutateAsync({ staffId, ...edits });
      setEditingProfile((prev) => {
        const next = { ...prev };
        delete next[staffId];
        return next;
      });
      showToast('Profile updated', 'success');
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to update profile', 'error');
    }
  };

  const handleUpdateAvailability = async (staffId: string) => {
    const edits = editingAvailability[staffId];
    if (!edits) return;
    try {
      // Build availability object from day-based edits
      const availability: Record<string, string | undefined> = {};
      DAYS.forEach((day) => {
        const dayEdits = edits[day];
        if (dayEdits?.start !== undefined) {
          availability[`${day}StartTime`] = dayEdits.start || undefined;
        }
        if (dayEdits?.end !== undefined) {
          availability[`${day}EndTime`] = dayEdits.end || undefined;
        }
      });
      await updateAvailabilityMutation.mutateAsync({ staffId, availability });
      setEditingAvailability((prev) => {
        const next = { ...prev };
        delete next[staffId];
        return next;
      });
      showToast('Availability updated', 'success');
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to update availability', 'error');
    }
  };

  const handleRemoveMember = (staffId: string) => {
    setStaffToRemove(staffId);
    setRemoveConfirmOpen(true);
  };

  const confirmRemoveMember = async () => {
    if (!staffToRemove) return;
    try {
      await removeStaffMutation.mutateAsync(staffToRemove);
      showToast('Team member removed', 'success');
      setRemovingStaffId(null);
      setRemoveConfirmOpen(false);
      setStaffToRemove(null);
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to remove team member', 'error');
    }
  };

  const handleGiveRegisterAccess = async (row: RegisterAccessRow) => {
    if (!row.workspaceMemberId) return;
    setPendingRegisterMemberId(row.workspaceMemberId);
    try {
      await setRegisterAccessMutation.mutateAsync({
        workspaceMemberId: row.workspaceMemberId,
        allow: true,
      });
      showToast(`${row.name} can now work the register`, 'success');
    } catch (error: any) {
      showToast(
        error.response?.data?.message || 'We could not turn on register access. Try again.',
        'error'
      );
    } finally {
      setPendingRegisterMemberId(null);
    }
  };

  const confirmCancelInvite = async () => {
    if (!inviteToCancel) return;
    try {
      await cancelInviteMutation.mutateAsync(inviteToCancel.id);
      showToast('Invite cancelled', 'success');
    } catch (error: any) {
      showToast(error.response?.data?.message || 'We could not cancel the invite. Try again.', 'error');
    } finally {
      setInviteToCancel(null);
    }
  };

  const confirmRemoveFromTeam = async () => {
    const row = memberToRemove;
    if (!row?.workspaceMemberId) return;
    try {
      await removeWorkspaceMemberMutation.mutateAsync(row.workspaceMemberId);
      showToast(`${row.name} was removed from your team`, 'success');
      setMemberToRemove(null);
      refetchRegisterAccess();
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to remove team member', 'error');
    }
  };

  const confirmRemoveRegisterAccess = async () => {
    const row = registerToRemove;
    if (!row?.workspaceMemberId) return;
    setPendingRegisterMemberId(row.workspaceMemberId);
    try {
      await setRegisterAccessMutation.mutateAsync({
        workspaceMemberId: row.workspaceMemberId,
        allow: false,
      });
      showToast(`${row.name} can no longer work the register`, 'success');
      setRegisterToRemove(null);
    } catch (error: any) {
      showToast(
        error.response?.data?.message || 'We could not remove register access. Try again.',
        'error'
      );
    } finally {
      setPendingRegisterMemberId(null);
    }
  };

  const getAvailabilityValue = (staffMember: StaffMember, day: string, type: 'start' | 'end') => {
    if (!staffMember.availability) return '';
    const key = type === 'start' ? `${day}StartTime` : `${day}EndTime`;
    return (staffMember.availability as any)[key] || '';
  };

  const setAvailabilityValue = (staffId: string, day: string, type: 'start' | 'end', value: string) => {
    setEditingAvailability((prev) => {
      const dayKey = day;
      const existing = prev[staffId] || {};
      const dayEdits = existing[dayKey] || {};
      return {
        ...prev,
        [staffId]: {
          ...existing,
          [dayKey]: {
            ...dayEdits,
            [type === 'start' ? 'start' : 'end']: value,
          },
        },
      };
    });
  };

  return (
    <>
      <Head>
        <title>Team Members - FindA.Sale</title>
        <meta name="description" content="Manage your team members, roles, and availability" />
      </Head>

      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 py-12 px-4">
        <div className="max-w-5xl mx-auto">
          {/* Header */}
          <div className="mb-8">
            <Link
              href="/organizer/dashboard"
              className="text-sm text-blue-600 dark:text-blue-400 hover:underline mb-4 inline-block"
            >
              ← Back to Dashboard
            </Link>
            <h1 className="text-4xl font-bold text-gray-900 dark:text-white">Team Members</h1>
            <p className="text-gray-600 dark:text-gray-400 mt-2">
              Manage your team's roles, availability, and performance
            </p>
          </div>

          {/* Loading state */}
          {workspaceLoading || (staffLoading && workspace) ? (
            <div className="space-y-4">
              <Skeleton className="h-24 rounded-lg" />
              <Skeleton className="h-64 rounded-lg" />
            </div>
          ) : null}

          {/* Coverage gap alerts */}
          {!gapsLoading && coverageGaps && coverageGaps.length > 0 && (
            <div className="mb-8 space-y-2">
              {coverageGaps.map((gap) => (
                <div
                  key={gap.id}
                  className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-700 rounded-lg p-4 flex items-start gap-3"
                >
                  <AlertTriangle className="w-5 h-5 text-yellow-600 dark:text-yellow-500 flex-shrink-0 mt-0.5" />
                  <div className="flex-1">
                    <p className="text-sm font-medium text-yellow-800 dark:text-yellow-200">
                      {gap.message}
                    </p>
                    <p className="text-xs text-yellow-700 dark:text-yellow-300 mt-1">
                      {gap.saleName}, {gap.saleDate}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}

          {workspace && (
            <div className="space-y-8">
              {/* Invite form */}
              {isOwner && (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-gray-200 dark:border-gray-700">
                  <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-4">
                    Invite Team Member
                  </h3>
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Email Address
                      </label>
                      <input
                        type="email"
                        placeholder="colleague@example.com"
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Role
                      </label>
                      <select
                        value={inviteRole}
                        onChange={(e) => setInviteRole(e.target.value as 'ADMIN' | 'MANAGER' | 'MEMBER' | 'VIEWER')}
                        className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                      >
                        {INVITE_ROLES.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}, {r.description}
                          </option>
                        ))}
                      </select>
                    </div>
                    <button
                      onClick={handleInviteMember}
                      disabled={inviteMutation.isPending || !inviteEmail.trim()}
                      className="w-full px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition"
                    >
                      {inviteMutation.isPending ? 'Sending...' : 'Send Invite'}
                    </button>
                  </div>
                </div>
              )}

              {/* Pending Invites -- invites sent but not yet accepted (or expired).
                  Without this, the "Invitation sent" toast is the only confirmation
                  an owner ever gets that an invite exists. */}
              {isOwner && (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-6 border border-gray-200 dark:border-gray-700">
                  <h3 className="text-xl font-bold text-gray-900 dark:text-white mb-4">
                    Pending Invites
                  </h3>
                  {sentInvitesLoading ? (
                    <Skeleton className="h-16 rounded-lg" />
                  ) : !sentInvites || sentInvites.length === 0 ? (
                    <p className="text-sm text-gray-600 dark:text-gray-400">
                      No pending invites. Invitations you send appear here until they're accepted or expire.
                    </p>
                  ) : (
                    <ul className="space-y-3">
                      {sentInvites.map((invite) => (
                        <li
                          key={invite.id}
                          className="flex items-center justify-between gap-3 border border-gray-200 dark:border-gray-700 rounded-lg px-4 py-3"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                              {invite.inviteEmail}
                            </p>
                            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 flex items-center gap-1">
                              <Clock className="w-3 h-3" />
                              Invited {new Date(invite.invitedAt).toLocaleDateString()} &middot; Expires {new Date(invite.expiresAt).toLocaleDateString()}
                            </p>
                          </div>
                          <div className="flex items-center gap-3 flex-shrink-0">
                            <span className="text-xs font-medium px-2 py-1 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">
                              {displayRole(invite.role)}
                            </span>
                            <button
                              onClick={() => setInviteToCancel(invite)}
                              disabled={cancelInviteMutation.isPending}
                              aria-label={`Cancel the invite to ${invite.inviteEmail}`}
                              className="text-sm font-medium text-red-700 dark:text-red-300 hover:underline disabled:opacity-50"
                            >
                              Cancel
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Who can work the register */}
              <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-6">
                <h2 className="text-2xl font-bold text-gray-900 dark:text-white">
                  Who can work the register
                </h2>
                <p className="text-base text-gray-600 dark:text-gray-400 mt-2 mb-6">
                  {isOwner
                    ? 'The register is the checkout screen you use at the market. Turn it on for anyone who takes payments for you.'
                    : 'The register is the checkout screen used at the market. Only the market owner can change this list.'}
                </p>

                {registerAccessLoading ? (
                  <Skeleton className="h-32 rounded-lg" />
                ) : registerAccessError ? (
                  <div className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-5">
                    <p className="text-base font-semibold text-red-800 dark:text-red-200">
                      We could not load who can work the register.
                    </p>
                    <p className="text-sm text-red-700 dark:text-red-300 mt-1">
                      Check your internet, then press Try again.
                    </p>
                    <button
                      onClick={() => refetchRegisterAccess()}
                      className="mt-4 w-full sm:w-auto px-5 py-3 min-h-[48px] bg-red-600 text-white rounded-lg hover:bg-red-700 transition text-base font-semibold"
                    >
                      Try again
                    </button>
                  </div>
                ) : (
                  <>
                    {isOwner && otherRegisterRows.length === 0 && (
                      <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 p-5 mb-4">
                        <p className="text-base font-semibold text-gray-900 dark:text-white">
                          You are the only person on the team.
                        </p>
                        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                          Invite someone with the form above. When they accept, come back here and press Give register access.
                        </p>
                      </div>
                    )}

                    {isOwner && otherRegisterRows.length > 0 && !someoneElseHasAccess && (
                      <div className="rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-5 mb-4">
                        <p className="text-base font-semibold text-blue-900 dark:text-blue-100">
                          Nobody else can work the register yet.
                        </p>
                        <p className="text-sm text-blue-800 dark:text-blue-200 mt-1">
                          Find their name below and press Give register access.
                        </p>
                      </div>
                    )}

                    <div className="space-y-3">
                      {registerRows.map((row) => {
                        const rowKey = row.workspaceMemberId || 'workspace-owner';
                        const busy =
                          !!row.workspaceMemberId && pendingRegisterMemberId === row.workspaceMemberId;

                        return (
                          <div
                            key={rowKey}
                            className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 rounded-lg border border-gray-200 dark:border-gray-700 p-4"
                          >
                            <div className="min-w-0">
                              <p className="text-base font-semibold text-gray-900 dark:text-white break-words">
                                {row.name}
                                {row.isOwner ? ' (you)' : ''}
                              </p>
                              {row.email && (
                                <p className="text-sm text-gray-600 dark:text-gray-400 break-words">
                                  {row.email}
                                </p>
                              )}
                              <div className="flex items-start gap-2 mt-2">
                                {row.isOwner ? (
                                  <>
                                    <CheckCircle2 className="w-5 h-5 text-green-600 dark:text-green-400 flex-shrink-0 mt-0.5" />
                                    <span className="text-sm font-medium text-green-700 dark:text-green-300">
                                      Can work the register. You own this market, so this is always on.
                                    </span>
                                  </>
                                ) : !row.accepted ? (
                                  <>
                                    <Clock className="w-5 h-5 text-gray-500 dark:text-gray-400 flex-shrink-0 mt-0.5" />
                                    <span className="text-sm text-gray-600 dark:text-gray-400">
                                      Has not accepted the invite yet.
                                    </span>
                                  </>
                                ) : row.canWorkRegister ? (
                                  <>
                                    <CheckCircle2 className="w-5 h-5 text-green-600 dark:text-green-400 flex-shrink-0 mt-0.5" />
                                    <span className="text-sm font-medium text-green-700 dark:text-green-300">
                                      Can work the register
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <XCircle className="w-5 h-5 text-gray-500 dark:text-gray-400 flex-shrink-0 mt-0.5" />
                                    <span className="text-sm text-gray-600 dark:text-gray-400">
                                      Cannot work the register
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>

                            <div className="sm:flex-shrink-0">
                              {row.isOwner || !isOwner ? null : !row.accepted ? (
                                <p className="text-sm text-gray-600 dark:text-gray-400">
                                  You can turn this on once they accept.
                                </p>
                              ) : row.canWorkRegister ? (
                                <button
                                  onClick={() => setRegisterToRemove(row)}
                                  disabled={busy}
                                  className="w-full sm:w-auto px-5 py-3 min-h-[48px] border-2 border-red-600 dark:border-red-500 text-red-700 dark:text-red-300 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50 transition text-base font-semibold"
                                >
                                  {busy ? 'Working...' : 'Remove register access'}
                                </button>
                              ) : (
                                <button
                                  onClick={() => handleGiveRegisterAccess(row)}
                                  disabled={busy}
                                  className="w-full sm:w-auto px-5 py-3 min-h-[48px] bg-green-700 text-white rounded-lg hover:bg-green-800 disabled:opacity-50 transition text-base font-semibold"
                                >
                                  {busy ? 'Working...' : 'Give register access'}
                                </button>
                              )}
                              {isOwner && !row.isOwner && !row.canWorkRegister && row.workspaceMemberId && (
                                <button
                                  onClick={() => setMemberToRemove(row)}
                                  disabled={removeWorkspaceMemberMutation.isPending}
                                  className="mt-2 w-full text-sm font-medium text-red-700 dark:text-red-300 hover:underline disabled:opacity-50"
                                >
                                  Remove from team
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* Team Overview Header */}
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-2xl font-bold text-gray-900 dark:text-white">Your Team</h2>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                    {members.length} member{members.length !== 1 ? 's' : ''}
                  </p>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                    Hours and job details for the people who can work the register.
                  </p>
                </div>
              </div>

              {/* Member cards */}
              {staffError ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-12 text-center border border-gray-200 dark:border-gray-700">
                  <div className="text-4xl mb-4">⚠️</div>
                  <p className="text-gray-600 dark:text-gray-400">
                    We couldn't load your team right now. Try refreshing the page.
                  </p>
                </div>
              ) : members.length === 0 ? (
                <div className="bg-white dark:bg-gray-800 rounded-lg p-12 text-center border border-gray-200 dark:border-gray-700">
                  <div className="text-4xl mb-4">👤</div>
                  <p className="text-gray-600 dark:text-gray-400">
                    No team members yet. Invite someone to get started.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {members.map((member) => (
                    <div
                      key={member.id}
                      className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden transition"
                    >
                      {/* Collapsed view */}
                      <button
                        onClick={() => handleToggleExpand(member.id)}
                        className="w-full p-4 flex items-center justify-between hover:bg-gray-50 dark:hover:bg-gray-700/50 transition"
                      >
                        <div className="flex items-center gap-4 flex-1 text-left">
                          <div className="flex-1">
                            <h3 className="font-semibold text-gray-900 dark:text-white">
                              {member.workspaceMember?.organizer?.businessName || member.workspaceMember?.user?.name || 'Unknown'}
                            </h3>
                            <div className="flex items-center gap-3 mt-1">
                              <span
                                className={`inline-block px-2 py-1 text-xs font-semibold rounded ${
                                  ROLE_COLORS[displayRole(member.role)] || ROLE_COLORS.MEMBER
                                }`}
                              >
                                {displayRole(member.role)}
                              </span>
                              {member.department && (
                                <span className="text-xs text-gray-600 dark:text-gray-400">
                                  {member.department}
                                </span>
                              )}
                            </div>
                          </div>
                          {member.primaryPhone && (
                            <div className="text-xs text-gray-600 dark:text-gray-400">
                              {member.primaryPhone}
                            </div>
                          )}
                        </div>
                        {expandedCards[member.id] ? (
                          <ChevronUp className="w-5 h-5 text-gray-400" aria-label="Collapse member details" />
                        ) : (
                          <ChevronDown className="w-5 h-5 text-gray-400" aria-label="Expand member details" />
                        )}
                      </button>

                      {/* Expanded view */}
                      {expandedCards[member.id] && (
                        <div className="border-t border-gray-200 dark:border-gray-700 p-4 space-y-6">
                          {/* Contact info */}
                          <div>
                            <h4 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">
                              Contact Information
                            </h4>
                            <div className="space-y-2 text-sm">
                              <div className="flex items-center gap-2 text-gray-700 dark:text-gray-300">
                                <Mail className="w-4 h-4" />
                                {member.workspaceMember?.organizer?.user?.email || member.workspaceMember?.user?.email || 'N/A'}
                              </div>
                              <div className="flex items-center gap-2 text-gray-700 dark:text-gray-300">
                                <Phone className="w-4 h-4" />
                                {member.primaryPhone || 'Not provided'}
                              </div>
                            </div>
                          </div>

                          {/* Role and department */}
                          <div className="grid grid-cols-2 gap-4">
                            <div>
                              <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-2 uppercase">
                                Role
                              </label>
                              <select
                                value={editingProfile[member.id]?.role ?? displayRole(member.role)}
                                onChange={(e) =>
                                  setEditingProfile((prev) => ({
                                    ...prev,
                                    [member.id]: {
                                      ...prev[member.id],
                                      role: e.target.value,
                                    },
                                  }))
                                }
                                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white"
                              >
                                {MEMBER_ROLES.map((r) => (
                                  <option key={r.value} value={r.value}>
                                    {r.label}
                                  </option>
                                ))}
                              </select>
                              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                                {MEMBER_ROLES.find((r) => r.value === (editingProfile[member.id]?.role ?? displayRole(member.role)))?.description}
                              </p>
                            </div>
                            <div>
                              <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-2 uppercase">
                                Department
                              </label>
                              <input
                                type="text"
                                placeholder="e.g., Sales"
                                value={editingProfile[member.id]?.department ?? member.department ?? ''}
                                onChange={(e) =>
                                  setEditingProfile((prev) => ({
                                    ...prev,
                                    [member.id]: {
                                      ...prev[member.id],
                                      department: e.target.value || undefined,
                                    },
                                  }))
                                }
                                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-sm text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500"
                              />
                            </div>
                          </div>

                          {/* Availability grid */}
                          <div>
                            <h4 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">
                              Availability
                            </h4>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              {DAYS.map((day, idx) => {
                                const startValue =
                                  editingAvailability[member.id]?.[day]?.start ??
                                  getAvailabilityValue(member, day, 'start');
                                const endValue =
                                  editingAvailability[member.id]?.[day]?.end ??
                                  getAvailabilityValue(member, day, 'end');

                                return (
                                  <div key={day} className="flex items-end gap-2">
                                    <div className="flex-1">
                                      <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
                                        {DAY_LABELS[idx]}
                                      </label>
                                      <div className="flex gap-2">
                                        <input
                                          type="time"
                                          value={startValue}
                                          onChange={(e) =>
                                            setAvailabilityValue(member.id, day, 'start', e.target.value)
                                          }
                                          className="flex-1 min-w-0 px-2 py-2 border border-gray-300 dark:border-gray-600 rounded text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                                          placeholder="Start"
                                        />
                                        <input
                                          type="time"
                                          value={endValue}
                                          onChange={(e) =>
                                            setAvailabilityValue(member.id, day, 'end', e.target.value)
                                          }
                                          className="flex-1 min-w-0 px-2 py-2 border border-gray-300 dark:border-gray-600 rounded text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                                          placeholder="End"
                                        />
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>

                          {/* Action buttons */}
                          <div className="flex gap-3 pt-4 border-t border-gray-200 dark:border-gray-700">
                            <button
                              onClick={() => handleUpdateProfile(member.id)}
                              disabled={
                                updateProfileMutation.isPending ||
                                !editingProfile[member.id]
                              }
                              className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 transition text-sm font-medium"
                            >
                              Save Profile
                            </button>
                            <button
                              onClick={() => handleUpdateAvailability(member.id)}
                              disabled={
                                updateAvailabilityMutation.isPending ||
                                !editingAvailability[member.id]
                              }
                              className="flex-1 px-4 py-2 bg-green-700 text-white rounded-lg hover:bg-green-800 disabled:opacity-50 transition text-sm font-medium"
                            >
                              Save Availability
                            </button>
                            {isOwner && member.workspaceMember?.role !== 'OWNER' && (
                              <button
                                onClick={() => handleRemoveMember(member.id)}
                                disabled={removeStaffMutation.isPending}
                                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 transition text-sm font-medium flex items-center gap-2"
                                aria-label="Remove team member"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={removeConfirmOpen}
        title="Remove Team Member"
        message="Are you sure? This will remove the team member from your workspace."
        confirmLabel="Remove"
        onConfirm={confirmRemoveMember}
        onCancel={() => {
          setRemoveConfirmOpen(false);
          setStaffToRemove(null);
        }}
        variant="danger"
      />

      <ConfirmDialog
        isOpen={!!inviteToCancel}
        title="Cancel invite"
        message={`The link we sent to ${inviteToCancel?.inviteEmail || 'this person'} will stop working.`}
        confirmLabel="Cancel invite"
        cancelLabel="Keep invite"
        onConfirm={confirmCancelInvite}
        onCancel={() => setInviteToCancel(null)}
        variant="danger"
      />

      <ConfirmDialog
        isOpen={!!memberToRemove}
        title="Remove Team Member"
        message={`${memberToRemove?.name || 'This person'} will no longer be part of your workspace.`}
        confirmLabel="Remove"
        onConfirm={confirmRemoveFromTeam}
        onCancel={() => setMemberToRemove(null)}
        variant="danger"
      />

      <ConfirmDialog
        isOpen={!!registerToRemove}
        title="Remove register access"
        message={`${registerToRemove?.name || 'This person'} will not be able to open the register. Their hours and job details on this page are cleared too. Past sales they rang up stay in your records.`}
        confirmLabel="Remove access"
        cancelLabel="Keep access"
        onConfirm={confirmRemoveRegisterAccess}
        onCancel={() => setRegisterToRemove(null)}
        variant="danger"
      />
    </>
  );
};

export default OrganizerMembersPage;
