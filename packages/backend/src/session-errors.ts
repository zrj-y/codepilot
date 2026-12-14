export class SessionNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class ApprovalNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(approvalId: string) {
    super(`Approval request not found: ${approvalId}`);
    this.name = 'ApprovalNotFoundError';
  }
}

export class TaskNodeNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(nodeId: string) {
    super(`Task node not found: ${nodeId}`);
    this.name = 'TaskNodeNotFoundError';
  }
}

export class SessionBusyError extends Error {
  public readonly statusCode = 409;
  constructor(sessionId: string) {
    super(`Session ${sessionId} is currently busy executing another task.`);
    this.name = 'SessionBusyError';
  }
}

export class SessionStateError extends Error {
  public readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'SessionStateError';
  }
}

export class ApprovalConflictError extends Error {
  public readonly statusCode = 409;
  constructor(approvalId: string, status: string) {
    super(`Approval ${approvalId} has already been resolved with status ${status}.`);
    this.name = 'ApprovalConflictError';
  }
}
