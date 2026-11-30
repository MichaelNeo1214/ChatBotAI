/**
 * Connector catalogue (Section 18.1).
 *
 * Each entry is the contract for one provider: how it authenticates, the exact
 * least-privilege scopes the app will ever request, which non-secret fields a
 * connection needs, and the actions the agent may take once the account
 * approves specific resources.
 *
 * `scopes` is a hard ceiling. A browser asking for `drive` is downgraded to the
 * catalogue's read-only scope rather than trusted, so a compromised frontend
 * cannot widen an install.
 */

export type IntegrationProviderId =
  | 'google_drive'
  | 'google_calendar'
  | 'gmail'
  | 'dropbox'
  | 'onedrive'
  | 'github'
  | 'gitlab'
  | 'notion'
  | 'slack'
  | 'discord'
  | 'telegram'
  | 'microsoft_teams'
  | 'custom_rest_api'
  | 'webhook';

export type ProviderAuthType = 'oauth2' | 'api_key' | 'webhook' | 'none';

export interface CredentialField {
  key: string;
  label: string;
  /** `secret` fields are encrypted and never echoed by the API. */
  type: 'text' | 'secret' | 'url';
  required: boolean;
  placeholder?: string;
}

export interface ProviderAction {
  id: string;
  label: string;
  description: string;
  /** What the account approves in `allowed_resources` before this can run. */
  resourceHint: string;
}

export interface IntegrationProvider {
  id: IntegrationProviderId;
  name: string;
  description: string;
  category: 'storage' | 'calendar' | 'email' | 'code' | 'notes' | 'messaging' | 'custom';
  authType: ProviderAuthType;
  scopes: readonly string[];
  authorizeUrl?: string;
  tokenUrl?: string;
  apiBase?: string;
  resourceLabel: string;
  credentialFields: readonly CredentialField[];
  actions: readonly ProviderAction[];
}

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

export const PROVIDERS: readonly IntegrationProvider[] = [
  {
    id: 'google_drive',
    name: 'Google Drive',
    description: 'Read selected files and folders from Drive.',
    category: 'storage',
    authType: 'oauth2',
    scopes: [
      'https://www.googleapis.com/auth/drive.metadata.readonly',
      'https://www.googleapis.com/auth/drive.readonly',
    ],
    authorizeUrl: GOOGLE_AUTH,
    tokenUrl: GOOGLE_TOKEN,
    apiBase: 'https://www.googleapis.com',
    resourceLabel: 'Drive files and folders',
    credentialFields: [],
    actions: [
      {
        id: 'read_file',
        label: 'Read a file',
        description: 'Reads the text of one approved Drive file.',
        resourceHint: 'file id',
      },
      {
        id: 'search_files',
        label: 'Search files',
        description: 'Searches approved Drive files by name.',
        resourceHint: 'folder id',
      },
    ],
  },
  {
    id: 'google_calendar',
    name: 'Google Calendar',
    description: 'Read the schedule of selected calendars.',
    category: 'calendar',
    authType: 'oauth2',
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    authorizeUrl: GOOGLE_AUTH,
    tokenUrl: GOOGLE_TOKEN,
    apiBase: 'https://www.googleapis.com',
    resourceLabel: 'Calendar ids',
    credentialFields: [],
    actions: [
      {
        id: 'read_schedule',
        label: 'Read schedule',
        description: 'Lists upcoming events from an approved calendar.',
        resourceHint: 'calendar id',
      },
    ],
  },
  {
    id: 'gmail',
    name: 'Gmail',
    description: 'Search approved mailboxes without sending on your behalf.',
    category: 'email',
    authType: 'oauth2',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    authorizeUrl: GOOGLE_AUTH,
    tokenUrl: GOOGLE_TOKEN,
    apiBase: 'https://gmail.googleapis.com',
    resourceLabel: 'Mailbox labels',
    credentialFields: [],
    actions: [
      {
        id: 'search_emails',
        label: 'Search emails',
        description: 'Searches an approved mailbox by query.',
        resourceHint: 'label or INBOX',
      },
      {
        id: 'read_email',
        label: 'Read an email',
        description: 'Reads one message from an approved mailbox.',
        resourceHint: 'label or INBOX',
      },
    ],
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    description: 'Read selected Dropbox folders.',
    category: 'storage',
    authType: 'oauth2',
    scopes: ['files.content.read', 'account_info.read'],
    authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
    tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
    apiBase: 'https://api.dropboxapi.com',
    resourceLabel: 'Folders',
    credentialFields: [],
    actions: [
      {
        id: 'search_files',
        label: 'Search files',
        description: 'Searches an approved folder.',
        resourceHint: 'folder path',
      },
    ],
  },
  {
    id: 'onedrive',
    name: 'OneDrive',
    description: 'Read selected OneDrive folders.',
    category: 'storage',
    authType: 'oauth2',
    scopes: ['Files.Read', 'User.Read', 'offline_access'],
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    apiBase: 'https://graph.microsoft.com',
    resourceLabel: 'Folders',
    credentialFields: [],
    actions: [
      {
        id: 'search_files',
        label: 'Search files',
        description: 'Searches an approved folder.',
        resourceHint: 'folder path',
      },
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Read issues and open new ones in approved repositories.',
    category: 'code',
    authType: 'oauth2',
    scopes: ['read:user', 'repo:status', 'public_repo'],
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    apiBase: 'https://api.github.com',
    resourceLabel: 'Repositories (owner/name)',
    credentialFields: [],
    actions: [
      {
        id: 'list_issues',
        label: 'List issues',
        description: 'Lists open issues in an approved repository.',
        resourceHint: 'owner/name',
      },
      {
        id: 'create_issue',
        label: 'Create issue',
        description: 'Opens an issue in an approved repository.',
        resourceHint: 'owner/name',
      },
    ],
  },
  {
    id: 'gitlab',
    name: 'GitLab',
    description: 'Read issues and open new ones in approved projects.',
    category: 'code',
    authType: 'oauth2',
    scopes: ['read_api', 'read_user'],
    authorizeUrl: 'https://gitlab.com/oauth/authorize',
    tokenUrl: 'https://gitlab.com/oauth/token',
    apiBase: 'https://gitlab.com',
    resourceLabel: 'Projects (path)',
    credentialFields: [],
    actions: [
      {
        id: 'list_issues',
        label: 'List issues',
        description: 'Lists issues in an approved project.',
        resourceHint: 'group/project',
      },
      {
        id: 'create_issue',
        label: 'Create issue',
        description: 'Opens an issue in an approved project.',
        resourceHint: 'group/project',
      },
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search pages shared with the integration.',
    category: 'notes',
    authType: 'oauth2',
    scopes: ['read_content'],
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    apiBase: 'https://api.notion.com',
    resourceLabel: 'Pages and databases',
    credentialFields: [],
    actions: [
      {
        id: 'search_pages',
        label: 'Search pages',
        description: 'Searches pages shared with the connection.',
        resourceHint: 'workspace',
      },
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Send messages to approved channels.',
    category: 'messaging',
    authType: 'oauth2',
    scopes: ['channels:read', 'chat:write', 'search:read'],
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    apiBase: 'https://slack.com',
    resourceLabel: 'Channels',
    credentialFields: [],
    actions: [
      {
        id: 'send_message',
        label: 'Send message',
        description: 'Posts a message to an approved channel.',
        resourceHint: 'channel id',
      },
      {
        id: 'list_channels',
        label: 'List channels',
        description: 'Lists channels the connection can see.',
        resourceHint: 'workspace',
      },
    ],
  },
  {
    id: 'discord',
    name: 'Discord',
    description: 'Send messages through an approved bot webhook.',
    category: 'messaging',
    authType: 'api_key',
    scopes: ['identify', 'guilds'],
    apiBase: 'https://discord.com',
    resourceLabel: 'Channels',
    credentialFields: [
      {
        key: 'botToken',
        label: 'Bot token',
        type: 'secret',
        required: true,
        placeholder: 'Bot token from the Discord developer portal',
      },
    ],
    actions: [
      {
        id: 'send_message',
        label: 'Send message',
        description: 'Posts a message to an approved channel.',
        resourceHint: 'channel id',
      },
    ],
  },
  {
    id: 'telegram',
    name: 'Telegram',
    description: 'Send messages with a bot token.',
    category: 'messaging',
    authType: 'api_key',
    scopes: [],
    apiBase: 'https://api.telegram.org',
    resourceLabel: 'Chat ids',
    credentialFields: [
      {
        key: 'botToken',
        label: 'Bot token',
        type: 'secret',
        required: true,
        placeholder: '123456:ABC-DEF...',
      },
    ],
    actions: [
      {
        id: 'send_message',
        label: 'Send message',
        description: 'Posts a message to an approved chat.',
        resourceHint: 'chat id',
      },
    ],
  },
  {
    id: 'microsoft_teams',
    name: 'Microsoft Teams',
    description: 'Send messages to approved chats and channels.',
    category: 'messaging',
    authType: 'oauth2',
    scopes: ['Chat.Read', 'ChatMessage.Send', 'ChannelMessage.Send', 'offline_access'],
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    apiBase: 'https://graph.microsoft.com',
    resourceLabel: 'Chats and channels',
    credentialFields: [],
    actions: [
      {
        id: 'send_message',
        label: 'Send message',
        description: 'Posts a message to an approved chat or channel.',
        resourceHint: 'chat id',
      },
    ],
  },
  {
    id: 'custom_rest_api',
    name: 'Custom REST API',
    description: 'Call one approved HTTPS endpoint, with optional headers.',
    category: 'custom',
    authType: 'api_key',
    scopes: ['read', 'write'],
    resourceLabel: 'Endpoint paths',
    credentialFields: [
      {
        key: 'baseUrl',
        label: 'Base URL',
        type: 'url',
        required: true,
        placeholder: 'https://api.example.com',
      },
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: false,
        placeholder: 'Optional bearer token or API key',
      },
      {
        key: 'headerName',
        label: 'API key header',
        type: 'text',
        required: false,
        placeholder: 'Authorization',
      },
    ],
    actions: [
      {
        id: 'request',
        label: 'Call endpoint',
        description: 'Calls an approved path and returns the JSON response.',
        resourceHint: 'path prefix',
      },
    ],
  },
  {
    id: 'webhook',
    name: 'Webhook',
    description: 'Deliver signed events to one HTTPS endpoint.',
    category: 'custom',
    authType: 'webhook',
    scopes: [],
    resourceLabel: 'Event names',
    credentialFields: [
      {
        key: 'url',
        label: 'Webhook URL',
        type: 'url',
        required: true,
        placeholder: 'https://example.com/hooks/chatbot',
      },
      {
        key: 'secret',
        label: 'Signing secret',
        type: 'secret',
        required: false,
        placeholder: 'Used to sign each delivery',
      },
    ],
    actions: [
      {
        id: 'deliver',
        label: 'Deliver event',
        description: 'Posts a signed JSON event to the webhook.',
        resourceHint: 'event name',
      },
    ],
  },
];

export function getProvider(id: string): IntegrationProvider | undefined {
  return PROVIDERS.find((provider) => provider.id === id);
}

export function isProviderId(value: unknown): value is IntegrationProviderId {
  return typeof value === 'string' && PROVIDERS.some((provider) => provider.id === value);
}

/** Narrows browser-requested scopes to the catalogue's read-only ceiling. */
export function resolveScopes(provider: IntegrationProvider, requested: unknown): string[] {
  if (!Array.isArray(requested) || requested.length === 0) return [...provider.scopes];
  const allowed = new Set(provider.scopes);
  const narrowed = requested.filter(
    (scope): scope is string => typeof scope === 'string' && allowed.has(scope),
  );
  return narrowed.length > 0 ? [...new Set(narrowed)] : [...provider.scopes];
}

export function providerSummary(provider: IntegrationProvider): Record<string, unknown> {
  return {
    id: provider.id,
    name: provider.name,
    description: provider.description,
    category: provider.category,
    auth_type: provider.authType,
    scopes: provider.scopes,
    resource_label: provider.resourceLabel,
    credential_fields: provider.credentialFields.map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
    })),
    actions: provider.actions,
  };
}
