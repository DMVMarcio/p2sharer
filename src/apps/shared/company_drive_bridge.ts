export interface CompanyDriveDocumentSummary {
  id: string;
  name: string;
  filename: string;
  sizeBytes: number;
  updatedAt: number;
}

export interface CompanyDriveDocument extends CompanyDriveDocumentSummary {
  content: string;
}

export interface CompanyDriveBridge {
  listDocuments(kind: 'notepad' | 'whiteboard'): Promise<CompanyDriveDocumentSummary[]>;
  getDocument(itemId: string): Promise<CompanyDriveDocument>;
  saveDocument(input: {
    name: string;
    kind: 'notepad' | 'whiteboard';
    content: string;
    overwriteItemId?: string;
  }): Promise<{ id: string; name: string; folderName?: string }>;
}

let activeBridge: CompanyDriveBridge | null = null;

export function setCompanyDriveBridge(bridge: CompanyDriveBridge | null): void {
  activeBridge = bridge;
}

export function getCompanyDriveBridge(): CompanyDriveBridge | null {
  return activeBridge;
}
