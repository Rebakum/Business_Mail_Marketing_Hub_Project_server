// routes/auth.routes.ts
import { Router } from "express";
import { AuthController } from "./auth.controller";
import { authenticate } from "@/app/middleware/authenticates";
import {
    loginRateLimit,
    registrationRateLimit,
    verificationRequestRateLimit,
} from "@/app/middleware/authRateLimiter";

const router = Router();

router.post(
    "/register",
    registrationRateLimit,
    AuthController.createUser
);

router.post(
    "/resend-verification-email",
    verificationRequestRateLimit,
    AuthController.resendVerificationEmail,
);


router.post(
    "/login",
    loginRateLimit,
    AuthController.loginUser
);

router.post(
    "/refresh",
    AuthController.refresh
);

// GET /api/v1/auth/me — returns the currently authenticated user
router.get(
    "/me",
    authenticate,
    AuthController.getMe
);

// POST /api/v1/auth/logout — revokes the active session and clears auth cookies
router.post(
    "/logout",
    AuthController.logout
);

export const AuthRouter = router;
