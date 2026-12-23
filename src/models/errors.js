/** Thrown when the user leaves a prompt (Ctrl+C / Esc): stops the whole run, not only the current track. */
class PromptCancelledError extends Error {
  constructor(message = 'Cancelled by user.') {
    super(message);
    this.name = 'PromptCancelledError';
  }
}

module.exports = { PromptCancelledError };
