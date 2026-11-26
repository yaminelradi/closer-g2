export const config = {
  port: Number(process.env.PORT || 8787),
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  liveModel: process.env.CLAUDE_LIVE_MODEL || 'claude-haiku-5-5',
  followupModel: process.env.CLAUDE_FOLLOWUP_MODEL || 'claude-sonnet-5-5',
  sttKey: process.env.STT_API_KEY || '',
  sttBaseUrl: (process.env.STT_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  sttModel: process.env.STT_MODEL || 'whisper-large-v3-turbo',
};

export const hasClaude = () => Boolean(config.anthropicKey);
export const hasStt = () => Boolean(config.sttKey);
