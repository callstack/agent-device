export type MediaCommandResult = {
  action: 'add';
  platform: 'ios' | 'android';
  /** The name the gallery holds the photo under. */
  fileName: string;
  message: string;
};
