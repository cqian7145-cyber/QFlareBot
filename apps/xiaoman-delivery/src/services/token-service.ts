import {
  generateCsprngToken,
  isValidShareTokenFormat,
  sha256Hex,
} from '../utils/crypto';

export interface GeneratedShareToken {
  readonly token: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
  readonly sharePageUrl: string;
  readonly directDownloadUrl: string;
}

export class TokenService {
  private readonly publicBaseUrl: string;

  constructor(publicBaseUrl = 'https://download.xizimist.com') {
    this.publicBaseUrl = publicBaseUrl.replace(/\/+$/g, '');
  }

  async issueShareToken(): Promise<GeneratedShareToken> {
    const { token, tokenPrefix } = generateCsprngToken(32); // 256 bits entropy
    const tokenHash = await sha256Hex(token);
    return {
      token,
      tokenHash,
      tokenPrefix,
      sharePageUrl: `${this.publicBaseUrl}/s/${token}`,
      directDownloadUrl: `${this.publicBaseUrl}/d/${token}`,
    };
  }

  validateFormat(token: string): boolean {
    return isValidShareTokenFormat(token);
  }

  async hashToken(token: string): Promise<string> {
    return sha256Hex(token);
  }

  buildUrls(token: string): { sharePageUrl: string; directDownloadUrl: string } {
    return {
      sharePageUrl: `${this.publicBaseUrl}/s/${token}`,
      directDownloadUrl: `${this.publicBaseUrl}/d/${token}`,
    };
  }
}
