import type { IAuthenticateGeneric, Icon, ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * A FlurryPORT access token (it starts with fp_) and the API base. The token is created in
 * FlurryPORT and pasted here; a read-only token is enough, because the node only reads what an
 * endpoint received. The credential test reads the account's projects.
 */
export class FlurryPortPipesApi implements ICredentialType {
  name = 'flurryPortPipesApi';
  displayName = 'FlurryPORT Pipes API';
  icon: Icon = {
    light: 'file:../nodes/FlurryPortPipes/flurryport-pipes.svg',
    dark: 'file:../nodes/FlurryPortPipes/flurryport-pipes.dark.svg',
  };
  documentationUrl = 'https://flurryport.io/docs/pipes/n8n';
  properties: INodeProperties[] = [
    {
      displayName: 'Access Token',
      name: 'accessToken',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      // Wording approved 2026-12-09. The labels are the ones on the Settings page.
      description:
        'In FlurryPORT, open Settings and choose Generate token under Access tokens. Read-only is enough. Leave Redact PII off, or events arrive with personal data masked. The token starts with fp_ and is shown once.',
    },
    {
      displayName: 'API Base URL',
      name: 'baseUrl',
      type: 'string',
      default: 'https://api.flurryport.io',
      description: 'Leave as is unless FlurryPORT told you otherwise',
    },
  ];

  authenticate: IAuthenticateGeneric = {
    type: 'generic',
    properties: {
      headers: {
        Authorization: '=Bearer {{$credentials.accessToken}}',
      },
    },
  };

  test: ICredentialTestRequest = {
    request: {
      baseURL: '={{$credentials.baseUrl}}',
      url: '/api/v1/projects',
      method: 'GET',
    },
  };
}
