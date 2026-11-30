/**
 * Structured release notes and the "What's New" badge (Section 21).
 *
 * Releases are code, not database rows: they ship with the deployment and a
 * client cannot edit them. The database only remembers which version an
 * account has acknowledged, which is what drives the badge.
 */

import { getLastSeenChangelogVersion } from '../db/repositories/feedback.ts';

export interface ChangelogSection {
  heading: string;
  items: string[];
}

export interface Release {
  version: string;
  date: string;
  title: string;
  summary: string;
  sections: ChangelogSection[];
}

export const RELEASES: readonly Release[] = [
  {
    version: '2.0.0',
    date: '2026-11-29',
    title: 'Connections, plans and a quality loop',
    summary:
      'Connect the tools you already use, see exactly what your account spends, and tell us where answers go wrong.',
    sections: [
      {
        heading: 'Integrations',
        items: [
          'Fourteen connectors, including Google Drive, Gmail, Calendar, GitHub, Slack and custom webhooks.',
          'Choose the exact folders, repositories, calendars and channels the assistant may read.',
          'OAuth tokens, bot tokens and webhook secrets are encrypted at rest.',
          'Every integration request is logged and blocked from private network addresses.',
        ],
      },
      {
        heading: 'Subscription and usage',
        items: [
          'Five plans with monthly and yearly billing, trials, upgrades and downgrades.',
          'A usage dashboard that separates platform-free tokens from your own API key.',
          'Daily message, monthly token, per-model, image and file quotas with clear limits.',
          'Payment history and printable invoices.',
        ],
      },
      {
        heading: 'Feedback and quality',
        items: [
          'Structured reports for incorrect information, harmful content and technical issues.',
          'A bug and feature suggestion portal with upvotes.',
          'Per-model satisfaction statistics on your own feedback.',
        ],
      },
    ],
  },
  {
    version: '1.9.0',
    date: '2026-11-21',
    title: 'Projects, agents and the activity center',
    summary: 'Organise work into projects, run multi-step agents and watch long tasks finish.',
    sections: [
      {
        heading: 'Work',
        items: [
          'Projects, workspaces and collections with search.',
          'Custom assistants and a tool registry.',
          'A background activity center for generations and indexing.',
        ],
      },
    ],
  },
];

export const LATEST_RELEASE: Release = RELEASES[0]!;

export interface ChangelogView {
  releases: readonly Release[];
  latest: Release;
  last_seen_version: string | null;
  unseen: boolean;
  badge: boolean;
  unread_count: number;
}

export function changelogFor(userId: string | undefined): ChangelogView {
  if (userId === undefined) {
    // A signed-out visitor can read the notes but has no account to badge.
    return {
      releases: RELEASES,
      latest: LATEST_RELEASE,
      last_seen_version: null,
      unseen: false,
      badge: false,
      unread_count: 0,
    };
  }
  const lastSeen = getLastSeenChangelogVersion(userId);
  const seenIndex = lastSeen === null ? -1 : RELEASES.findIndex((release) => release.version === lastSeen);
  // A version the deployment no longer lists counts as fully read.
  const unseenReleases =
    lastSeen === null
      ? RELEASES.length
      : seenIndex === -1
        ? 0
        : seenIndex;
  const unseen = unseenReleases > 0;
  return {
    releases: RELEASES,
    latest: LATEST_RELEASE,
    last_seen_version: lastSeen,
    unseen,
    badge: unseen,
    unread_count: unseenReleases,
  };
}
