import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { useMe } from '@/hooks/useMe.js';
import { Skeleton } from '@/components/ui/skeleton.js';

/** Gatekeeper for every route that needs a logged-in member — redirects to `/login` when `GET /api/auth/me` 401s, renders a skeleton while that's still loading. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const me = useMe();

  if (me.isLoading) {
    return (
      <div className="flex h-dvh flex-col gap-4 p-8">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-full w-full" />
      </div>
    );
  }

  if (me.isError || !me.data) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
}
