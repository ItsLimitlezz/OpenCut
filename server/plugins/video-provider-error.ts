/** An error that a video provider answered with. Below 500 it surely turned the request down. */
export class VideoProviderError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'VideoProviderError';
    this.status = status;
  }
}
