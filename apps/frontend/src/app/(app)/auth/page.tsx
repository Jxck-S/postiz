export const dynamic = 'force-dynamic';
import { Register } from '@gitroom/frontend/components/auth/register';
import { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { isGeneralServerSide } from '@gitroom/helpers/utils/is.general.server.side';
import { canRegisterServerSide } from '@gitroom/frontend/components/auth/can.register';
export const metadata: Metadata = {
  title: `${isGeneralServerSide() ? 'Postiz' : 'Gitroom'} Register`,
  description: '',
};
export default async function Auth(params: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const searchParams = (await params?.searchParams) || {};
  // ?provider= is the return of a "continue with" sign-in: existing accounts
  // are signed in there and the backend decides about new ones
  if (!searchParams.provider && !(await canRegisterServerSide())) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(searchParams)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) {
          query.append(key, item);
        }
      }
    }
    const search = query.toString();
    redirect(`/auth/login${search ? `?${search}` : ''}`);
  }
  return <Register />;
}
