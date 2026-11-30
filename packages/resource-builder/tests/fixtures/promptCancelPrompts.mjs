/**
 * The cancelling prompter: every question rejects with the error inquirer
 * raises when the user presses Ctrl+C.
 */
class ExitPromptError extends Error {
  constructor() {
    super('User force closed the prompt');
    this.name = 'ExitPromptError';
  }
}

async function cancelled() {
  throw new ExitPromptError();
}

export const input = cancelled;
export const select = cancelled;
export const checkbox = cancelled;
export const confirm = cancelled;
