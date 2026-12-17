import { getT } from '@gitroom/react/translation/get.translation.service.backend';

export const dynamic = 'force-dynamic';
import { ReactNode } from 'react';
import clsx from 'clsx';
import loadDynamic from 'next/dynamic';
import { TestimonialComponent } from '@gitroom/frontend/components/auth/testimonial.component';
import { AttributionComponent } from '@gitroom/frontend/components/auth/attribution.component';
import { LogoTextComponent } from '@gitroom/frontend/components/ui/logo-text.component';
import { MantineWrapper } from '@gitroom/react/helpers/mantine.wrapper';
import { Toaster } from '@gitroom/react/toaster/toaster';
import { isTruthyEnv } from '@gitroom/helpers/utils/is.truthy.env';
const ReturnUrlComponent = loadDynamic(() => import('./return.url.component'));
export default async function AuthLayout({
  children,
}: {
  children: ReactNode;
}) {
  const t = await getT();
  // self-hosted instances can drop the marketing panel (read on each request,
  // so changing it only needs a restart)
  const hideMarketing = isTruthyEnv(process.env.DISABLE_AUTH_MARKETING);

  return (
    <MantineWrapper>
      <Toaster />
      <div className="bg-[#0E0E0E] flex flex-1 p-[12px] gap-[12px] min-h-screen w-screen text-white">
        {/*<style>{`html, body {overflow-x: hidden;}`}</style>*/}
        <ReturnUrlComponent />
        <AttributionComponent />
        <div
          className={clsx(
            'flex flex-col py-[40px] px-[20px] flex-1 rounded-[12px] text-white p-[12px] bg-[#1A1919]',
            hideMarketing
              ? 'lg:max-w-[600px] lg:mx-auto'
              : 'lg:w-[600px] lg:flex-none'
          )}
        >
          <div className="w-full max-w-[440px] mx-auto justify-center gap-[20px] h-full flex flex-col text-white">
            <LogoTextComponent />
            <div className="flex">{children}</div>
          </div>
        </div>
        {!hideMarketing && (
          <div className="text-[36px] flex-1 pt-[88px] hidden lg:flex flex-col items-center">
            <div className="text-center">
              Over <span className="text-[42px] text-[#FC69FF]">20,000+</span>{' '}
              Entrepreneurs use
              <br />
              Postiz To Grow Their Social Presence
            </div>
            <TestimonialComponent />
          </div>
        )}
      </div>
    </MantineWrapper>
  );
}
