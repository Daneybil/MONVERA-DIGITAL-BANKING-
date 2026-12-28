import { Router, Response } from 'express';
import {
  requireFirebaseAuth,
  requireAdminAuth,
  type AuthenticatedRequest,
} from './authMiddleware';
import {
  createGrantApplication,
  listCustomerGrantApplications,
  getCustomerGrantApplicationsWithEligibility,
  getCustomerGrantApplicationById,
  listAdminGrantApplications,
  getGrantFundingReserveSummary,
  getGrantFundingReserveLedger,
  provisionGrantFundingReserve,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  validateGrantId,
  type GrantServiceDeps,
} from './grantService';

function validateRouteGrantIdParam(req: AuthenticatedRequest): string {
  const rawUrlPath = String(req.originalUrl || req.url || '').split('?')[0];
  const segments = rawUrlPath.split('/').filter(Boolean);
  const myAppsIdx = segments.indexOf('my-applications');
  const grantsIdx = segments.indexOf('grants');
  const rawSegment =
    myAppsIdx >= 0 && segments[myAppsIdx + 1]
      ? segments[myAppsIdx + 1]
      : grantsIdx >= 0 && segments[grantsIdx + 1]
        ? segments[grantsIdx + 1]
        : req.params.grantId;

  validateGrantId(rawSegment);
  return validateGrantId(req.params.grantId);
}

function sendGrantRouteError(res: Response, err: any, fallbackMessage: string) {
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  const errorCode = typeof err?.errorCode === 'string' ? err.errorCode : 'GRANT_SERVICE_ERROR';
  const message = typeof err?.message === 'string' && err.message.trim() ? err.message : fallbackMessage;
  if (statusCode >= 500) {
    console.error(`[grantRoutes] ${statusCode} ${errorCode}: ${message}`);
  }
  return res.status(statusCode).json({
    success: false,
    errorCode,
    error: message,
  });
}

export function createGrantRouter(deps?: GrantServiceDeps): Router {
  const router = Router();

  // --- CUSTOMER ENDPOINTS (Authenticated Firebase Customer Only) ---

  router.post('/api/grants/apply', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const authUid = req.auth?.uid;
    if (!authUid) {
      return res.status(401).json({
        success: false,
        errorCode: 'UNAUTHORIZED',
        error: 'Authentication is required to submit a grant application.',
      });
    }

    try {
      const application = await createGrantApplication(
        {
          authenticatedUid: authUid,
          authenticatedEmail: req.auth?.email,
          payload: req.body,
        },
        deps
      );
      return res.status(201).json({
        success: true,
        application,
      });
    } catch (err: any) {
      return sendGrantRouteError(res, err, 'Unable to submit grant application.');
    }
  });

  router.get('/api/grants/my-applications', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const authUid = req.auth?.uid;
    if (!authUid) {
      return res.status(401).json({
        success: false,
        errorCode: 'UNAUTHORIZED',
        error: 'Authentication is required.',
      });
    }

    try {
      const result = await getCustomerGrantApplicationsWithEligibility(authUid, deps);
      return res.json({
        success: true,
        applications: result.applications,
        eligibility: result.eligibility,
      });
    } catch (err: any) {
      return sendGrantRouteError(res, err, 'Unable to load grant applications.');
    }
  });

  router.get(
    '/api/grants/my-applications/:grantId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const authUid = req.auth?.uid;
      if (!authUid) {
        return res.status(401).json({
          success: false,
          errorCode: 'UNAUTHORIZED',
          error: 'Authentication is required.',
        });
      }

      try {
        const validatedGrantId = validateRouteGrantIdParam(req);
        const application = await getCustomerGrantApplicationById(authUid, validatedGrantId, deps);
        return res.json({
          success: true,
          application,
        });
      } catch (err: any) {
        return sendGrantRouteError(res, err, 'Unable to load grant application.');
      }
    }
  );

  // --- ADMIN ENDPOINTS (Strict requireAdminAuth Middleware) ---

  router.get('/api/admin/grants', requireAdminAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const rawReserveLimit = req.query.reserveLedgerLimit !== undefined ? Number(req.query.reserveLedgerLimit) : undefined;
      const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
      const paymentStatus =
        typeof req.query.paymentStatus === 'string' && req.query.paymentStatus.trim()
          ? req.query.paymentStatus.trim()
          : undefined;
      const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : undefined;

      const result = await listAdminGrantApplications(deps, {
        limit: Number.isFinite(rawLimit) ? rawLimit : undefined,
        cursor,
        status: status as any,
        paymentStatus: paymentStatus as any,
        reserveLedgerLimit: Number.isFinite(rawReserveLimit) ? rawReserveLimit : undefined,
      });
      return res.json({
        success: true,
        applications: result.applications,
        summary: result.summary,
        summaryScope: result.summaryScope,
        fundingReserve: result.fundingReserve,
        reserveHistory: result.reserveHistory,
        pagination: result.pagination,
      });
    } catch (err: any) {
      return sendGrantRouteError(res, err, 'Unable to retrieve grant applications for admin review.');
    }
  });

  router.get('/api/admin/grants/reserve/history', requireAdminAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const [fundingReserve, reserveHistory] = await Promise.all([
        getGrantFundingReserveSummary(deps),
        getGrantFundingReserveLedger(deps, Number.isFinite(rawLimit) ? rawLimit : undefined),
      ]);
      return res.json({
        success: true,
        fundingReserve,
        reserveHistory,
      });
    } catch (err: any) {
      return sendGrantRouteError(res, err, 'Unable to retrieve grant funding reserve history.');
    }
  });

  router.post(
    '/api/admin/grants/reserve/provision',
    requireAdminAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const adminUid = req.auth?.uid;
      if (!adminUid) {
        return res.status(403).json({
          success: false,
          errorCode: 'FORBIDDEN',
          error: 'Administrator identity required.',
        });
      }

      try {
        const result = await provisionGrantFundingReserve(
          {
            adminUid,
            adminEmail: req.auth?.email,
            payload: req.body,
          },
          deps
        );
        return res.json({
          success: true,
          fundingReserve: result.fundingReserve,
          ledgerEntry: result.ledgerEntry,
          message: result.message,
        });
      } catch (err: any) {
        return sendGrantRouteError(res, err, 'Unable to update grant funding reserve.');
      }
    }
  );

  router.patch(
    '/api/admin/grants/:grantId/review',
    requireAdminAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const adminUid = req.auth?.uid;
      if (!adminUid) {
        return res.status(403).json({
          success: false,
          errorCode: 'FORBIDDEN',
          error: 'Administrator identity required.',
        });
      }

      try {
        const validatedGrantId = validateRouteGrantIdParam(req);
        const result = await reviewGrantApplication(
          {
            grantId: validatedGrantId,
            adminUid,
            adminEmail: req.auth?.email,
            payload: req.body,
          },
          deps
        );
        return res.json({
          success: true,
          application: result.application,
          creditedNow: result.creditedNow,
          isDuplicateCredit: result.isDuplicateCredit,
          message: result.message,
        });
      } catch (err: any) {
        return sendGrantRouteError(res, err, 'Unable to record grant review decision.');
      }
    }
  );

  router.patch(
    '/api/admin/grants/:grantId/payment-status',
    requireAdminAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const adminUid = req.auth?.uid;
      if (!adminUid) {
        return res.status(403).json({
          success: false,
          errorCode: 'FORBIDDEN',
          error: 'Administrator identity required.',
        });
      }

      try {
        const validatedGrantId = validateRouteGrantIdParam(req);
        const result = await updateGrantPaymentStatus(
          {
            grantId: validatedGrantId,
            adminUid,
            adminEmail: req.auth?.email,
            payload: req.body,
          },
          deps
        );
        return res.json({
          success: true,
          application: result.application,
          creditedNow: result.creditedNow,
          isDuplicateCredit: result.isDuplicateCredit,
          message: result.message,
        });
      } catch (err: any) {
        return sendGrantRouteError(res, err, 'Unable to update grant payment status.');
      }
    }
  );

  return router;
}
