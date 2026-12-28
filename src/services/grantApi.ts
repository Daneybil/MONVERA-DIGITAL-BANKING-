import { auth } from './firebase';
import { getApiEndpoint, getAuthHeaders, getCustomerAuthHeaders } from './api';
import type {
  GrantApplicationCustomerView,
  GrantApplicationAdminView,
  GrantAdminSummaryCounts,
  GrantAdminSummaryScope,
  GrantFundingReserveSummary,
  GrantReserveLedgerEntry,
  AdminGrantReserveProvisionPayload,
  CreateGrantApplicationPayload,
  AdminGrantReviewPayload,
  AdminGrantPaymentStatusPayload,
  GrantEligibilityStatus,
} from '../types/grant';

async function fetchGrantWithAuthRetry(
  endpoint: string,
  buildHeaders: (forceRefresh?: boolean) => Promise<Record<string, string>>,
  init?: Omit<RequestInit, 'headers'>
): Promise<Response> {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const targetUrl = getApiEndpoint(cleanEndpoint);

  const runFetch = async (headers: Record<string, string>) => {
    const requestHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...headers,
    };
    try {
      return await fetch(targetUrl, { ...init, headers: requestHeaders });
    } catch (err) {
      if (targetUrl !== cleanEndpoint) {
        return await fetch(cleanEndpoint, { ...init, headers: requestHeaders });
      }
      throw err;
    }
  };

  const headers = await buildHeaders(false);
  const res = await runFetch(headers);

  if (res.status === 401 && auth?.currentUser) {
    try {
      const refreshed = await buildHeaders(true);
      if (refreshed['Authorization']) {
        return await runFetch(refreshed);
      }
    } catch {}
  }

  return res;
}

export async function parseGrantJsonResponse<T>(res: Response, actionLabel: string): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();

  if (!trimmed) {
    if (!res.ok) {
      throw new Error(`Failed to ${actionLabel} (HTTP ${res.status}).`);
    }
    throw new Error(`Unable to ${actionLabel}: service returned an empty response (HTTP ${res.status}).`);
  }

  const looksLikeHtml =
    contentType.includes('text/html') ||
    /^<!doctype\s+html/i.test(trimmed) ||
    /^<html[\s>]/i.test(trimmed);

  if (looksLikeHtml) {
    if (!res.ok) {
      throw new Error(
        `Unable to ${actionLabel}: service returned an HTML error page instead of JSON (HTTP ${res.status}).`
      );
    }
    throw new Error(
      `Unable to ${actionLabel}: service returned an HTML page instead of JSON (HTTP ${res.status}). The grant API endpoint may not be deployed or properly routed.`
    );
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      `Unable to ${actionLabel}: service returned an unexpected non-JSON response (HTTP ${res.status}).`
    );
  }

  const isFailedEnvelope =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.success === false;
  if (!res.ok || isFailedEnvelope) {
    const serverMessage =
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.error === 'string' &&
      parsed.error.trim()
        ? parsed.error.trim()
        : '';
    throw new Error(serverMessage || `Failed to ${actionLabel} (HTTP ${res.status}).`);
  }

  return parsed as T;
}

export function normalizeMyGrantApplicationsResponse(
  parsed: unknown,
  status: number
): {
  success: boolean;
  applications: GrantApplicationCustomerView[];
  eligibility?: GrantEligibilityStatus;
} {
  let applications: unknown;
  let eligibility: GrantEligibilityStatus | undefined;

  if (Array.isArray(parsed)) {
    applications = parsed;
  } else if (parsed !== null && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.applications)) {
      applications = obj.applications;
    } else if (
      obj.data !== null &&
      typeof obj.data === 'object' &&
      !Array.isArray(obj.data) &&
      Array.isArray((obj.data as Record<string, unknown>).applications)
    ) {
      applications = (obj.data as Record<string, unknown>).applications;
    } else if (Array.isArray(obj.data)) {
      applications = obj.data;
    }

    const rawElig =
      obj.eligibility && typeof obj.eligibility === 'object' && !Array.isArray(obj.eligibility)
        ? (obj.eligibility as Record<string, unknown>)
        : obj.data &&
            typeof obj.data === 'object' &&
            !Array.isArray(obj.data) &&
            (obj.data as Record<string, unknown>).eligibility &&
            typeof (obj.data as Record<string, unknown>).eligibility === 'object'
          ? ((obj.data as Record<string, unknown>).eligibility as Record<string, unknown>)
          : undefined;

    if (
      rawElig &&
      typeof rawElig.canApply === 'boolean' &&
      typeof rawElig.permanentlyIneligible === 'boolean' &&
      typeof rawElig.reasonCode === 'string'
    ) {
      eligibility = {
        canApply: rawElig.canApply,
        reasonCode: rawElig.reasonCode as GrantEligibilityStatus['reasonCode'],
        permanentlyIneligible: rawElig.permanentlyIneligible,
        message: typeof rawElig.message === 'string' ? rawElig.message : null,
        blockingApplicationId:
          typeof rawElig.blockingApplicationId === 'string' ? rawElig.blockingApplicationId : null,
        blockingReferenceNumber:
          typeof rawElig.blockingReferenceNumber === 'string' ? rawElig.blockingReferenceNumber : null,
        rejectedCount: typeof rawElig.rejectedCount === 'number' ? rawElig.rejectedCount : 0,
        unclassifiedRecordIds: Array.isArray(rawElig.unclassifiedRecordIds)
          ? rawElig.unclassifiedRecordIds.filter((id): id is string => typeof id === 'string')
          : [],
      };
    }
  }

  if (
    !Array.isArray(applications) ||
    applications.some((item) => item === null || typeof item !== 'object' || Array.isArray(item))
  ) {
    throw new Error(
      `Unable to load your grant applications: service returned an unexpected response format (HTTP ${status}).`
    );
  }

  return {
    success: true,
    applications: applications as GrantApplicationCustomerView[],
    eligibility,
  };
}

export const grantApi = {
  async submitGrantApplication(
    payload: CreateGrantApplicationPayload
  ): Promise<{ success: boolean; application: GrantApplicationCustomerView }> {
    const res = await fetchGrantWithAuthRetry('/api/grants/apply', getCustomerAuthHeaders, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return parseGrantJsonResponse(res, 'submit grant application');
  },

  async getMyGrantApplications(): Promise<{
    success: boolean;
    applications: GrantApplicationCustomerView[];
    eligibility?: GrantEligibilityStatus;
  }> {
    const res = await fetchGrantWithAuthRetry('/api/grants/my-applications', getCustomerAuthHeaders, {
      method: 'GET',
    });
    const parsed = await parseGrantJsonResponse<unknown>(res, 'load your grant applications');
    return normalizeMyGrantApplicationsResponse(parsed, res.status);
  },

  async getMyGrantApplicationById(grantId: string): Promise<{
    success: boolean;
    application: GrantApplicationCustomerView;
  }> {
    const res = await fetchGrantWithAuthRetry(
      `/api/grants/my-applications/${encodeURIComponent(grantId)}`,
      getCustomerAuthHeaders,
      { method: 'GET' }
    );
    return parseGrantJsonResponse(res, 'load grant application details');
  },

  async getAdminGrantApplications(params?: {
    limit?: number;
    cursor?: string | null;
    status?: string;
    paymentStatus?: string;
    reserveLedgerLimit?: number;
  }): Promise<{
    success: boolean;
    applications: GrantApplicationAdminView[];
    summary: GrantAdminSummaryCounts;
    summaryScope?: GrantAdminSummaryScope;
    fundingReserve: GrantFundingReserveSummary;
    reserveHistory?: GrantReserveLedgerEntry[];
    pagination?: {
      limit: number;
      returned: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  }> {
    const query = new URLSearchParams();
    if (params?.limit !== undefined && Number.isFinite(params.limit)) {
      query.set('limit', String(params.limit));
    }
    if (params?.cursor) {
      query.set('cursor', params.cursor);
    }
    if (params?.status) {
      query.set('status', params.status);
    }
    if (params?.paymentStatus) {
      query.set('paymentStatus', params.paymentStatus);
    }
    if (params?.reserveLedgerLimit !== undefined && Number.isFinite(params.reserveLedgerLimit)) {
      query.set('reserveLedgerLimit', String(params.reserveLedgerLimit));
    }
    const qs = query.toString();
    const url = qs ? `/api/admin/grants?${qs}` : '/api/admin/grants';
    const res = await fetchGrantWithAuthRetry(url, getAuthHeaders, {
      method: 'GET',
    });
    return parseGrantJsonResponse(res, 'load grant applications');
  },

  async provisionGrantFundingReserve(
    payload: AdminGrantReserveProvisionPayload
  ): Promise<{
    success: boolean;
    fundingReserve: GrantFundingReserveSummary;
    ledgerEntry: GrantReserveLedgerEntry;
    message: string;
  }> {
    const res = await fetchGrantWithAuthRetry('/api/admin/grants/reserve/provision', getAuthHeaders, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return parseGrantJsonResponse(res, 'update grant funding reserve');
  },

  async reviewGrantApplicationAdmin(
    grantId: string,
    payload: AdminGrantReviewPayload
  ): Promise<{
    success: boolean;
    application: GrantApplicationAdminView;
    creditedNow: boolean;
    isDuplicateCredit: boolean;
    message: string;
  }> {
    const res = await fetchGrantWithAuthRetry(
      `/api/admin/grants/${encodeURIComponent(grantId)}/review`,
      getAuthHeaders,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
    return parseGrantJsonResponse(res, 'submit grant review decision');
  },

  async updateGrantPaymentStatusAdmin(
    grantId: string,
    payload: AdminGrantPaymentStatusPayload
  ): Promise<{
    success: boolean;
    application: GrantApplicationAdminView;
    creditedNow: boolean;
    isDuplicateCredit: boolean;
    message: string;
  }> {
    const res = await fetchGrantWithAuthRetry(
      `/api/admin/grants/${encodeURIComponent(grantId)}/payment-status`,
      getAuthHeaders,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
    return parseGrantJsonResponse(res, 'update grant payment status');
  },
};
