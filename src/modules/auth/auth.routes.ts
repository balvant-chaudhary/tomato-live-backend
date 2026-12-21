import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { loginSchema, registerSchema, type LoginInput, type RegisterInput } from './auth.schemas.js';
import { loginUser, registerUser } from './auth.service.js';

export const authRouter = Router();

authRouter.post('/register', validate({ body: registerSchema }), async (req, res) => {
  const input = req.validated?.body as RegisterInput;
  const result = await registerUser(input);
  res.status(201).json(result);
});

authRouter.post('/login', validate({ body: loginSchema }), async (req, res) => {
  const input = req.validated?.body as LoginInput;
  const result = await loginUser(input);
  res.status(200).json(result);
});

authRouter.get('/me', authenticate, (req, res) => {
  res.status(200).json(req.user);
});
