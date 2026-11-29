export type ToolStatus = 'invoked' | 'success' | 'error';

export type FileChangeData = {
  filePath: string;
  additions: number;
  deletions: number;
  /** Unified-diff hunks of the change (see FileChange in work-items.ts). */
  diff?: string;
};

export type ToolCallData = {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: ToolStatus;
  error?: string;
  // For file edits via applyDiff
  fileChange?: FileChangeData;
  // Short text result preview for non-edit tools
  resultPreview?: string;
  startedAt: number;
  finishedAt?: number;
};

