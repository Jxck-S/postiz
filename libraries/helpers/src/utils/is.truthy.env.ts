// An on/off setting read from the environment: "true", "1" or "yes" (any
// case) turn it on, anything else (or unset) leaves it off
export const isTruthyEnv = (value?: string) => {
  return ['true', '1', 'yes'].includes((value || '').trim().toLowerCase());
};
