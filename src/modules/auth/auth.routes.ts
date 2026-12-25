import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { ipKeyGenerator, rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { loginSchema, registerSchema, type LoginInput, type RegisterInput } from './auth.schemas.js';
import { loginUser, registerUser } from './auth.service.js';

const registerRateLimit = rateLimit({
  keyPrefix: 'auth:register',
  windowMs: 60_000,
  max: 30,
  keyGenerator: ipKeyGenerator,
});

const loginRateLimit = rateLimit({
  keyPrefix: 'auth:login',
  windowMs: 60_000,
  max: 30,
  keyGenerator: ipKeyGenerator,
});

export const authRouter = Router();

authRouter.post('/register', registerRateLimit, validate({ body: registerSchema }), async (req, res) => {
  const input = req.validated?.body as RegisterInput;
  const result = await registerUser(input);
  res.status(201).json(result);
});

authRouter.post('/login', loginRateLimit, validate({ body: loginSchema }), async (req, res) => {
  const input = req.validated?.body as LoginInput;
  const result = await loginUser(input);
  res.status(200).json(result);
});

authRouter.get('/me', authenticate, (req, res) => {
  res.status(200).json(req.user);
});
