import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@book2md/shared';
import bcrypt from 'bcryptjs';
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

    const count = await this.prisma.user.count();
    const role = count === 0 ? UserRole.ADMIN : UserRole.USER;

    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash: await bcrypt.hash(password, 10),
        role
      }
    });

    return this.issueTokens(user.id, user.email, user.role as UserRole);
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

  private issueTokens(sub: string, email: string, role: UserRole) {
    const accessToken = this.jwtService.sign({ sub, email, role }, { expiresIn: '1h' });
    const refreshToken = this.jwtService.sign({ sub, email, role }, { expiresIn: '30d' });
    return { accessToken, refreshToken, user: { id: sub, email, role } };
  }
}
