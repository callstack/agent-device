export type MaestroExportConfig = {
  appId?: string;
  env?: Record<string, string>;
};

export type MaestroExportCommand = string | Record<string, unknown>;

export type ConvertedWarning = string | { action: string; message: string };

export type ConvertedAction =
  | { kind: 'commands'; commands: MaestroExportCommand[]; warnings?: ConvertedWarning[] }
  | {
      kind: 'config';
      appId: string;
      commands: MaestroExportCommand[];
      warnings?: ConvertedWarning[];
    }
  | { kind: 'unsupported'; message: string };
