/**
 * What the line pages show someone who is signed in but may not run this line. The server lets only the organizer
 * account that owns the sale do it (backend controllers/lineController.ts), whatever their role in the team.
 */
import React from 'react';
import Link from 'next/link';
import { useMyWorkspaceMemberships } from '../hooks/useWorkspace';

const LineNotYours: React.FC = () => {
  const { data: teams = [] } = useMyWorkspaceMemberships();
  const team = teams[0];

  return (
    <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
      <div className="max-w-xl mx-auto px-4 py-16 text-center">
        <h1 className="text-2xl font-bold text-warm-900 dark:text-gray-100 mb-3">You can&apos;t run this line</h1>
        <p className="text-warm-700 dark:text-gray-300 mb-2">
          Only the organizer account that owns the sale can open the line and call people.
        </p>
        {team && (
          <p className="text-warm-700 dark:text-gray-300 mb-2 break-words">
            You are on the {team.workspaceName} team, but no team role includes the line yet. Ask the organizer to run it
            from their own account.
          </p>
        )}
        <Link
          href={team ? `/workspace/${team.workspaceSlug}` : '/'}
          className="inline-block mt-4 bg-amber-600 hover:bg-amber-700 text-white px-6 py-3 rounded-xl font-semibold"
        >
          {team ? 'Go to your team' : 'Go to the home page'}
        </Link>
      </div>
    </div>
  );
};

export default LineNotYours;
