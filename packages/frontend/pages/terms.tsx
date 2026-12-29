import React from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { describeInclusiveRates, MINIMUM_TRANSACTION_FEE_LABEL } from '../lib/platformFees';

const TermsPage = () => {
  const defaultCity = process.env.NEXT_PUBLIC_DEFAULT_CITY;
  const effectiveDate = 'August 9, 2026';

  return (
    <>
      <Head>
        <title>Terms of Service. FindA.Sale</title>
        <meta name="description" content={`Terms of Service for FindA.Sale. The marketplace for yard sales, garage sales, flea markets, and auctions ${defaultCity ? `in ${defaultCity} and beyond` : 'near you'}.`} />
      </Head>
      <div className="min-h-screen bg-white dark:bg-gray-800">
        <div className="max-w-4xl mx-auto px-4 py-12">
          <h1 className="text-4xl font-bold text-warm-900 dark:text-warm-100 mb-2">Terms of Service</h1>
          <p className="text-warm-500 dark:text-warm-400 mb-10">Effective date: {effectiveDate}</p>

          <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-8">
            These Terms of Service ("Terms") govern your use of FindA.Sale, operated by FindA.Sale LLC ("Company," "we,"
            "us," or "our"), a Michigan limited liability company. By accessing or using FindA.Sale at finda.sale (the
            "Platform"), you agree to be bound by these Terms. If you do not agree, do not use the Platform.
          </p>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">1. Eligibility</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              You must be at least 18 years old to create an account or make a purchase. By using the Platform you
              represent that you meet this age requirement and that any information you provide is accurate and complete.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">2. Description of Service</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              FindA.Sale is an online marketplace that connects organizers of yard sales, garage sales, flea markets, and auctions ("Organizers") with shoppers ("Buyers"). The Company facilitates transactions but is not a party to any sale between Organizer and Buyer.
              We do not own, inspect, or guarantee any items listed on the Platform.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">3. Accounts</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              You are responsible for maintaining the confidentiality of your account credentials and for all activity
              that occurs under your account. Notify us immediately at{' '}
              <a href="mailto:support@finda.sale" className="text-amber-600 hover:underline">support@finda.sale</a>{' '}
              if you suspect unauthorized access. We reserve the right to suspend or terminate accounts that violate
              these Terms.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">4. Organizer Terms</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              Organizers may list items from yard sales, garage sales, flea markets, or auctions for fixed-price purchase or auction. By listing items you represent
              that you have the legal right to sell those items and that all listing information is accurate.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Prohibited listings:</strong> You may not list stolen property, items requiring special licenses
              (e.g., regulated firearms, hazardous materials), counterfeit goods, or items that violate any applicable law.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Legal Authority to Sell:</strong> By listing items on FindA.Sale, you represent that you have the
              legal right to sell those items. This right may arise from ownership, a valid consignment agreement, power
              of attorney, or other lawful authority. You are solely responsible for securing and maintaining that
              authority.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>FindA.Sale's Limited Role:</strong> FindA.Sale is a marketplace platform only. We do not enter into
              consignment agreements with estate owners, sellers, or any third parties. If you list items on consignment,
              the consignment relationship exists solely between you (the Organizer) and the item owner. FindA.Sale
              assumes no liability for disputes between you and your consignors, and we cannot resolve ownership or
              consignment disputes. You must handle all such disputes directly with your consignor and seek legal counsel
              if necessary.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Organizer Indemnification:</strong> Organizers agree to indemnify and hold FindA.Sale harmless from any claims, losses, damages, or legal costs arising from disputes over consignment relationships, including claims by consignors that items were sold without proper authorization.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Payouts:</strong> Organizers receive proceeds via the payment processor connected to their
              account, currently Square, and additional payment processors we may add. Payouts are subject to that processor's own standard processing
              timelines and account agreement, including Square's{' '}
              <a href="https://squareup.com/us/en/legal/general/ua" target="_blank" rel="noopener noreferrer" className="text-amber-600 hover:underline">
                General Terms of Service
              </a>. Instant payouts, where enabled, are subject to the applicable processor's own instant payout
              policies. Purchases made before Stripe closed remain subject to the payment processor terms in effect at that time, and refunds and disputes on those purchases are handled by FindA.Sale support.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Fulfillment and Cancellation Obligations:</strong> Organizers may cancel a sale before any
              purchases are made. Once a Buyer has completed checkout, the Organizer is bound to fulfill. Specifically:
            </p>
            <ul className="list-disc list-inside text-warm-700 dark:text-warm-300 space-y-2 mb-3">
              <li>Organizers must acknowledge receipt of the purchase order within 24 hours of checkout completion.</li>
              <li>Pickup or delivery must occur within 30 days of the sale closing, unless the Organizer and Buyer agree to a different timeline in writing.</li>
              <li>If an Organizer fails to acknowledge, communicate, or fulfill within 30 days, the Buyer may file a dispute with FindA.Sale support at support@finda.sale.</li>
              <li>Organizers may only cancel after purchase if the item is no longer available due to circumstances beyond their control. Cancellation must be communicated immediately to the Buyer with a full refund offered.</li>
            </ul>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">4a. Sales Tax Obligations</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Organizer Responsibility:</strong> FindA.Sale does not calculate, collect, or remit sales tax on
              behalf of organizers. Organizers are solely responsible for registering for and remitting any applicable
              sales tax under federal, state, and local law, including Michigan state law and applicable local ordinances.
              FindA.Sale recommends consulting a tax professional regarding your specific obligations.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              <strong>Buyer Responsibility:</strong> Buyers should be aware that they may owe sales tax or use tax on
              items purchased, depending on their location and the applicable jurisdiction. Buyers are responsible for
              understanding their own tax obligations under their state law.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">5. Buyer Terms</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>All sales are final.</strong> Because items are second-hand or bulk goods sold by individual
              Organizers (from yard sales, garage sales, flea markets, or auctions), we do not accept returns or issue
              refunds except where required by law or where the item was materially misdescribed.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Disputes and Refunds:</strong> Purchases on FindA.Sale are made directly with the Organizer, and
              payment is processed through the payment processor connected to the Organizer&apos;s account
              (currently Square). If you believe a listing is
              fraudulent, the item is significantly misdescribed, or the Organizer failed to deliver, you must
              report the issue to{' '}
              <a href="mailto:support@finda.sale" className="text-amber-600 hover:underline">support@finda.sale</a>{' '}
              <strong>within 14 days of your purchase</strong>. Include a description of the issue, photos if
              available, and your order confirmation. FindA.Sale will relay your report to the Organizer and
              require a response within the timeframe in Section 13. Refunds are issued by the Organizer directly
              through their connected payment processor account. If the Organizer does not respond or does not
              resolve the issue, FindA.Sale may suspend the Organizer&apos;s account, and you may dispute the
              charge directly with your card issuer or with the applicable payment processor. FindA.Sale does not
              issue refunds itself and does not control the outcome of a card-issuer dispute.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Contact Support:</strong> Submit disputes via email to{' '}
              <a href="mailto:support@finda.sale" className="text-amber-600 hover:underline">support@finda.sale</a>{' '}
              or use our{' '}
              <a href="/contact" className="text-amber-600 hover:underline">contact form</a>.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Auctions:</strong> Placing a bid is a binding commitment to purchase at that price if you win.
              Auction winners must complete payment within 24 hours of sale close or the item may be released.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              <strong>Pickup:</strong> Unless otherwise noted by the Organizer, items must be picked up at the sale
              location. Shipping arrangements, if any, are solely between Buyer and Organizer.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">6. Platform Fees</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              FindA.Sale charges an <strong>inclusive platform fee</strong> on each completed transaction made through
              FindA.Sale, regardless of sale type (fixed-price or auction). That means sales paid on the FindA.Sale website
              and sales rung up on the FindA.Sale POS, including cash, Venmo, and Zelle sales. FindA.Sale charges no fee on
              sales made outside FindA.Sale, including items an Organizer marks sold in FindA.Sale only to keep inventory
              accurate. The fee is {describeInclusiveRates('SIMPLE')} on the SIMPLE plan and{' '}
              {describeInclusiveRates('PRO')} on the PRO and TEAMS plans, with a minimum of {MINIMUM_TRANSACTION_FEE_LABEL} per
              card transaction. On card payments the fee is deducted automatically when the payment is made. On cash, Venmo,
              and Zelle sales rung up on the POS, the fee is added to the Organizer&apos;s fee balance and collected from the
              Organizer&apos;s next card sale on FindA.Sale.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Auction buyer&apos;s premium.</strong> On auction items, the winning bidder pays a{' '}
              <strong>buyer&apos;s premium</strong> calculated as a percentage of the winning bid and charged at
              checkout in addition to the bid amount. The rate is <strong>5%</strong>. It is set by FindA.Sale, is
              the same on every auction, and is not configurable by the Organizer. It is disclosed on the sale page
              and on the bid form before a bid is placed, itemized at checkout, and acknowledged by the buyer before
              payment; the rate charged is always the rate disclosed.
              The buyer&apos;s premium is separate from and additional to the Organizer platform fee described above.
              An Organizer may elect to absorb the buyer&apos;s premium for a given auction sale, in which case the
              winning bidder is charged the bid amount only.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              The platform fee includes card payment processing for payments taken through FindA.Sale, so no
              separate processing charge is billed to the Organizer for those payments. We reserve the right to modify our fee structure with 30 days' notice to Organizers.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">7. Payment Processing</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              FindA.Sale uses one or more third-party payment processors to process payments and payouts on the
              Platform, currently Square, Inc., and additional payment processors we may add. The specific processor used for a given
              transaction depends on how the Organizer&apos;s account is set up. By making or receiving a payment
              on FindA.Sale, you agree to the terms of the processor actually used for your transaction,
              including Square's{' '}
              <a href="https://squareup.com/us/en/legal/general/ua" target="_blank" rel="noopener noreferrer" className="text-amber-600 hover:underline">
                General Terms of Service
              </a>{' '}
              and{' '}
              <a href="https://squareup.com/us/en/legal/general/privacy" target="_blank" rel="noopener noreferrer" className="text-amber-600 hover:underline">
                Privacy Notice
              </a>. FindA.Sale does not store full payment card information. Payment data is handled exclusively by
              the applicable processor's own PCI-compliant infrastructure. Purchases made before Stripe closed remain subject to the payment processor terms in effect at that time, and refunds and disputes on those purchases are handled by FindA.Sale support.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">8. Prohibited Conduct</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">You agree not to:</p>
            <ul className="list-disc list-inside text-warm-700 dark:text-warm-300 space-y-2">
              <li>Use the Platform for any unlawful purpose</li>
              <li>Scrape, copy, or aggregate Platform data without written permission</li>
              <li>Circumvent or attempt to circumvent the payment system (e.g., off-platform cash deals)</li>
              <li>Create fake listings, shill bids, or manipulate ratings</li>
              <li>Harass, threaten, or impersonate other users</li>
              <li>Introduce malware, bots, or automated scripts that damage Platform performance</li>
              <li>Resell access to the Platform or your account credentials</li>
            </ul>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">9. Intellectual Property</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              The FindA.Sale name, logo, and Platform software are owned by FindA.Sale LLC and protected by applicable
              intellectual property laws. You may not use our trademarks without prior written consent.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              By uploading photos or content to the Platform, you grant FindA.Sale a non-exclusive, royalty-free,
              worldwide license to display and promote that content in connection with the Platform.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">10. Disclaimers</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              THE PLATFORM IS PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED,
              INCLUDING BUT NOT LIMITED TO WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, OR
              NON-INFRINGEMENT. We do not warrant that the Platform will be uninterrupted, error-free, or free of
              viruses.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              We make no representations about the accuracy, completeness, or quality of any listing. You rely on
              Organizer-provided descriptions at your own risk.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">11. Limitation of Liability</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              TO THE MAXIMUM EXTENT PERMITTED BY LAW, FINDА.SALE LLC AND ITS MEMBERS, OFFICERS, AND AGENTS SHALL NOT
              BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, OR PUNITIVE DAMAGES ARISING FROM YOUR
              USE OF THE PLATFORM, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              OUR TOTAL LIABILITY TO YOU FOR ANY CLAIM ARISING FROM OR RELATED TO THESE TERMS OR YOUR USE OF THE
              PLATFORM SHALL NOT EXCEED THE GREATER OF (A) $100 OR (B) THE FEES PAID BY YOU TO FINDА.SALE IN THE
              THREE MONTHS PRECEDING THE CLAIM.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">12. Indemnification</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              You agree to indemnify and hold harmless FindA.Sale LLC and its members, officers, and agents from any
              claims, losses, liabilities, and expenses (including reasonable attorneys' fees) arising from your use of
              the Platform, your listings or purchases, or your violation of these Terms.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">13. Organizer Dispute Response</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              Organizers are required to respond to dispute inquiries from FindA.Sale within 48 hours of notification. Failure to respond within this window may result in automatic issuance of a refund to the buyer.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14. Governing Law & Disputes</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              These Terms are governed by the laws of the State of Michigan, without regard to conflict-of-law
              principles. Any dispute shall be resolved in the state or federal courts located in Kent County, Michigan,
              and you consent to personal jurisdiction in those courts.
            </p>
          </section>


          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14a. Refund &amp; Dispute Policy</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              Disputed purchases must be reported to{' '}
              <a href="mailto:support@finda.sale" className="text-amber-600 hover:underline">support@finda.sale</a>{' '}
              within 48 hours of the transaction. FindA.Sale will notify the Organizer and require a response
              within 7 business days per Section 13. Because the Organizer is the merchant of record on the
              transaction, any refund is issued by the Organizer directly through their connected payment
              processor account (currently Square). FindA.Sale
              does not hold or control the funds and cannot issue a refund on the Organizer&apos;s behalf. If the
              Organizer confirms fraud or material misrepresentation and does not resolve it, FindA.Sale may
              suspend the Organizer&apos;s account. Buyers who file chargebacks with their card issuer before
              contacting FindA.Sale support may have their accounts suspended.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14b. Chargebacks</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              If a buyer disputes a charge with their card issuer, the dispute is filed directly against the
              Organizer&apos;s connected payment processor account (currently Square), and the Organizer bears any resulting chargeback or dispute fee.{/* [ATTORNEY REVIEW: With Stripe Connect closed, who bears chargebacks and disputes on pre-closure Stripe transactions, and does this Organizer-liability language still hold for them?] */} The fee amount is set
              by the applicable payment processor, not by FindA.Sale, and will be disclosed to the Organizer
              through that processor&apos;s own terms and dashboard rather than a fixed amount stated here. The
              Organizer is responsible for responding to the dispute directly through the applicable
              processor&apos;s dashboard within that processor&apos;s deadlines. FindA.Sale does not absorb
              chargeback costs and does not manage or respond to disputes on the Organizer&apos;s behalf.
              Organizers who maintain chargeback rates exceeding 0.5% may have their accounts reviewed or
              suspended.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14c. Identity Verification</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              Before receiving payouts, organizers must complete the identity verification (KYC) process required
              by the payment processor their account uses, currently Square&apos;s own account
              verification process. FindA.Sale does not control the processor&apos;s KYC decisions. Payouts are subject to
              the applicable processor&apos;s own terms of service (Square&apos;s{' '}
              <a href="https://squareup.com/us/en/legal/general/ua" target="_blank" rel="noopener noreferrer" className="text-amber-600 hover:underline">
                General Terms of Service
              </a>{' '}
              ) and may be withheld by that processor for any reason consistent with its own policies.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14d. Tax Reporting (1099-K)</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              Organizers who receive payments through FindA.Sale may receive IRS Form 1099-K from the applicable
              payment processor (currently Square; Organizers with earlier Stripe transactions may also receive one from Stripe) if those
              transactions meet applicable reporting thresholds. Organizers are solely responsible for all federal,
              state, and local income tax reporting and payment obligations. FindA.Sale does not provide tax advice.{/* [ATTORNEY REVIEW: Who is responsible for 1099-K reporting in the year Stripe closed, given a mid-year change of processor?] */}
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">14e. Copyright / DMCA</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              FindA.Sale respects intellectual property rights. If you believe content on FindA.Sale infringes your
              copyright, please review our{' '}
              <a href="/dmca" className="text-amber-600 hover:underline">DMCA Policy</a>{' '}
              for instructions on submitting a takedown request. Users who repeatedly infringe copyrights will have
              their accounts terminated.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">15. Dispute Resolution and Arbitration</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed font-semibold mb-3">
              PLEASE READ THIS SECTION CAREFULLY. IT AFFECTS YOUR LEGAL RIGHTS.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              Any dispute, claim, or controversy arising out of or relating to these Terms or the use of FindA.Sale shall be resolved by binding arbitration administered by the American Arbitration Association under its Commercial Arbitration Rules, rather than in court, except that you may assert claims in small claims court if your claims qualify.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              The Federal Arbitration Act governs the interpretation and enforcement of this arbitration agreement. The arbitration will be conducted in Kent County, Michigan.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed mb-3">
              <strong>Class Action Waiver:</strong> You and FindA.Sale agree that each may bring claims against the other only in your or its individual capacity, and not as a plaintiff or class member in any purported class or representative proceeding.
            </p>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              You may opt out of this arbitration agreement by sending written notice to{' '}
              <a href="mailto:legal@finda.sale" className="text-amber-600 hover:underline">legal@finda.sale</a>{' '}
              within 30 days of first using FindA.Sale.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">16. Changes to These Terms</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              We may update these Terms at any time. When we do, we will post the revised Terms with an updated
              effective date. Continued use of the Platform after the effective date constitutes acceptance of the
              revised Terms. We will provide 14 days' advance notice of material changes via email to registered users.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-2xl font-semibold text-warm-800 dark:text-warm-200 mb-4">17. Contact</h2>
            <p className="text-warm-700 dark:text-warm-300 leading-relaxed">
              Questions about these Terms? Contact us at{' '}
              <a href="mailto:support@finda.sale" className="text-amber-600 hover:underline">support@finda.sale</a>.
            </p>
          </section>

          <div className="border-t border-warm-200 dark:border-gray-700 pt-6 text-sm text-warm-500 dark:text-warm-400">
            <p>
              See also our{' '}
              <Link href="/privacy" className="text-amber-600 hover:underline">Privacy Policy</Link>.
            </p>
          </div>
        </div>
      </div>
    </>
  );
};

export const getStaticProps = async () => {
  return { props: {} };
};

export default TermsPage;
