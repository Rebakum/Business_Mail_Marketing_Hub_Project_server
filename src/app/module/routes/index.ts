import express from 'express';
import { AuthRouter } from '../auth/auth.route';
import { AdminRouter } from '../admin/admin.route';
import { MailHubRouter } from '../mailHub/mailHub.route';

const router = express.Router();

const moduleRoutes = [

  // ── Authentication (Solo User / Customer) ──
  {
    path: '/auth',
    route: AuthRouter,
  },

  // ── Admin RBAC routes (Super Admin, Executive Admin, Employee) ──
  {
    path: '/admin',
    route: AdminRouter,
  },

  {
    path: '/mail-hub',
    route: MailHubRouter,
  },

  // //session
  // {
  //   path: '/session',
  //   route: SessionRoutes,
  // },

  //users
  // {
  //   path: '/users',
  //   route: UserRoutes,
  // },

  // //posts
  // {
  //   path: '/posts',
  //   route: PostRoutes,
  // },

  // //free assessment
  // {
  //   path: '/assessment',
  //   route: AssessmentRoutes,
  // },
];

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
