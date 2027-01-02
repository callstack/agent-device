export type MediaCommandResult = {
  action: 'add';
  platform: 'ios' | 'android';
  /** The name the gallery holds the photo or video under. */
  fileName: string;
  message: string;
};
