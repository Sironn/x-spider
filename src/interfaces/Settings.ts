export interface Settings_V1 {
  proxy: {
    enable: boolean;
    url: string;
    useSystem: boolean;
  };
  download: {
    savePath: string;
    fileNameTemplate: string;
  };
  app: {
    autoCheckUpdate: boolean;
    acceptPrerelease: boolean;
  };
}

export type DownloadRecordMode = 'database' | 'database_and_file';

export interface Settings_V2 {
  proxy: {
    enable: boolean;
    url: string;
    useSystem: boolean;
  };
  download: {
    saveDirBase: string;
    dirTemplate: string;
    fileNameTemplate: string;
    recordEnabled: boolean;
    recordMode: DownloadRecordMode;
  };
  app: {
    writeLogs: boolean;
  };
  webdav: {
    url: string;
    username: string;
    password: string;
    remotePath: string;
  };
}

export type Settings = Settings_V2;
