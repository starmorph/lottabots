export type ProjectDrive = { id: string; label: string; revision: number; botIds: string[] };
export type DrivePage = {
  entries: { path: string; directory: boolean }[];
  incomplete: boolean;
  nextOffset: number | null;
};
export type DrivePreview = { content: string; nextOffset: number | null };
export type InspectorDrive = { id: string; label: string; ready: boolean } | null;

export type DriveAttachment = { base64: string };
export type DriveChange = { path: string; bytes: number; sha256: string };
