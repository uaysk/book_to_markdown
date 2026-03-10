import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@book2md/database';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@book2md/shared';
import bcrypt from 'bcryptjs';
import { env } from '../env';
import { PrismaService } from '../prisma.service';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService
  ) {}

  async register(email: string, password: string) {
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new UnauthorizedException('Email already registered');
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await this.prisma.$transaction(
      async (tx) => {
        const count = await tx.user.count();
        const role = count === 0 ? UserRole.ADMIN : UserRole.USER;

        const createdUser = await tx.user.create({
          data: {
            email,
            passwordHash,
            role
          }
        });

        if (role === UserRole.ADMIN) {
          await tx.book.updateMany({
            where: { ownerId: null },
            data: { ownerId: createdUser.id }
          });
        }

        return createdUser;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable
      }
    );

    return this.issueTokens(user.id, user.email, user.role as UserRole);
  }

  async getBootstrapStatus() {
    const userCount = await this.prisma.user.count();
    return {
      bootstrapRequired: userCount === 0,
      userCount
    };
  }

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.issueTokens(user.id, user.email, user.role as UserRole);
  }

  async refresh(refreshToken: string) {
    let payload: { sub: string; email: string; role: string };
    try {
      payload = await this.jwtService.verifyAsync<{ sub: string; email: string; role: string }>(refreshToken, {
        secret: env.jwtRefreshSecret
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true }
    });

    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }

    return this.issueTokens(user.id, user.email, user.role as UserRole);
  }

  private issueTokens(sub: string, email: string, role: UserRole) {
    const accessToken = this.jwtService.sign({ sub, email, role }, { expiresIn: '1h' });
    const refreshToken = this.jwtService.sign({ sub, email, role }, { expiresIn: '30d' });
    return { accessToken, refreshToken, user: { id: sub, email, role } };
  }
}
