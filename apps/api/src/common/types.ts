import { UserRole } from '@book2md/shared';

export interface AuthUser {
  sub: string;
  email: string;
  role: UserRole;
}
