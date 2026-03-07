'use client';

import { ComponentProps, ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Button } from '@book2md/ui';

type SafeNavigateOptions = {
  hardFallback?: boolean;
};

export function useSafeNavigate(options?: SafeNavigateOptions) {
  const router = useRouter();
  const pathname = usePathname();

  return (href: string) => {
    const hardFallback = options?.hardFallback ?? true;
    router.push(href);

    if (!hardFallback) {
      return;
    }

    window.setTimeout(() => {
      if (window.location.pathname === pathname) {
        window.location.assign(href);
      }
    }, 80);
  };
}

type NavButtonProps = Omit<ComponentProps<typeof Button>, 'asChild'> & {
  href: string;
  children: ReactNode;
  hardFallback?: boolean;
};

export function NavButton({ href, children, hardFallback = true, ...props }: NavButtonProps) {
  const navigate = useSafeNavigate({ hardFallback });

  return (
    <Button
      {...props}
      type="button"
      onClick={() => {
        navigate(href);
      }}
    >
      {children}
    </Button>
  );
}
