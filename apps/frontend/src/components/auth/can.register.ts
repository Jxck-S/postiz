import { internalFetch } from '@gitroom/helpers/utils/internal.fetch';

// Server side only. Asks the backend whether a new account can be created
// with email and password: with DISABLE_REGISTRATION=true it answers yes only
// while the instance has no organization yet (the first user).
export const canRegisterServerSide = async () => {
  if (process.env.DISABLE_REGISTRATION !== 'true') {
    return true;
  }

  try {
    return !!(await (await internalFetch('/auth/can-register')).json())
      .register;
  } catch (err) {
    // the backend refuses the sign-up anyway, so the page keeps working
    return true;
  }
};
