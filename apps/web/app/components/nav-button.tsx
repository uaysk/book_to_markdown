'use client';

import { ComponentProps, ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Button } from '@book2md/ui';

export function useSafeNavigate() {
  const router = useRouter();
  const pathname = usePathname();

  return (href: string) => {
    router.push(href);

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
};

export function NavButton({ href, children, ...props }: NavButtonProps) {
  const navigate = useSafeNavigate();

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
