/** A tenant, with its own endpoints, events and API key. */
export class ApplicationResponse {
  id: string;
  name: string;
  /** The first characters of the API key, to tell keys apart. */
  apiKeyPrefix: string;
  /** Until when the replaced key works too; null if only the current one does. */
  previousKeyExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class ApplicationWithKeyResponse extends ApplicationResponse {
  /**
   * The API key. Only in this answer: only its hash is stored.
   *
   * @example "hr_<43 random characters>"
   */
  apiKey: string;
}

export class ApplicationListResponse {
  data: ApplicationResponse[];
  /** Pass as `?cursor=` to get the next page; null when there are no more. */
  nextCursor: string | null;
}
