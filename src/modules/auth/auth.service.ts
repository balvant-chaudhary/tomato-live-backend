import bcrypt from 'bcryptjs';
import { query, withTransaction } from '../../db/pool.js';
import { signAccessToken, type UserRole } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';

const BCRYPT_ROUNDS = 10;

export interface AuthResponseUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  actorId: string;
}

export interface AuthResponse {
  token: string;
  user: AuthResponseUser;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}

interface LoginRow extends UserRow {
  password_hash: string;
  actor_id: string | null;
}

interface IdRow {
  id: string;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === '23505';
}

export async function registerUser(input: RegisterInput): Promise<AuthResponse> {
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  const user = await withTransaction(async (client) => {
    let createdUser: UserRow;
    try {
      const userResult = await client.query<UserRow>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role`,
        [input.email, passwordHash, input.role, input.name],
      );
      createdUser = userResult.rows[0]!;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }

    let actorId = createdUser.id;

    if (input.role === 'restaurant') {
      const restaurantResult = await client.query<IdRow>(
        `INSERT INTO restaurants (user_id, name, lat, lng)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [createdUser.id, input.name, input.lat, input.lng],
      );
      actorId = restaurantResult.rows[0]!.id;
    } else if (input.role === 'rider') {
      const hasCoords = input.lat !== undefined && input.lng !== undefined;
      const riderResult = await client.query<IdRow>(
        `INSERT INTO riders (user_id, capacity, active_orders, last_lat, last_lng, last_seen_at)
         VALUES ($1, $2, 0, $3, $4, $5)
         RETURNING id`,
        [
          createdUser.id,
          input.capacity ?? 2,
          hasCoords ? input.lat : null,
          hasCoords ? input.lng : null,
          hasCoords ? new Date() : null,
        ],
      );
      actorId = riderResult.rows[0]!.id;
    }

    return {
      id: createdUser.id,
      email: createdUser.email,
      name: createdUser.name,
      role: createdUser.role,
      actorId,
    };
  });

  const token = signAccessToken({
    sub: user.id,
    role: user.role,
    actorId: user.actorId,
    email: user.email,
  });

  return { token, user };
}

export async function loginUser(input: LoginInput): Promise<AuthResponse> {
  const result = await query<LoginRow>(
    `SELECT
       u.id,
       u.email,
       u.name,
       u.role,
       u.password_hash,
       CASE
         WHEN u.role = 'restaurant' THEN r.id
         WHEN u.role = 'rider' THEN d.id
         ELSE u.id
       END AS actor_id
     FROM users u
     LEFT JOIN restaurants r ON u.role = 'restaurant' AND r.user_id = u.id
     LEFT JOIN riders d ON u.role = 'rider' AND d.user_id = u.id
     WHERE u.email = $1
     ORDER BY r.id ASC NULLS LAST
     LIMIT 1`,
    [input.email],
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const passwordValid = await bcrypt.compare(input.password, row.password_hash);
  if (!passwordValid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  if (!row.actor_id) {
    throw new AppError(500, 'ACTOR_PROFILE_MISSING', 'Linked actor profile not found for account');
  }

  const user: AuthResponseUser = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    actorId: row.actor_id,
  };

  const token = signAccessToken({
    sub: user.id,
    role: user.role,
    actorId: user.actorId,
    email: user.email,
  });

  return { token, user };
}
