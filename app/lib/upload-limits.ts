export type UploadPlan = "free" | "trial"

export const MAX_UPLOAD_BYTES: Record<UploadPlan, number> = {
  free: 1024 * 1024,
  trial: 10 * 1024 * 1024,
}

export const uploadLimitBytes = (plan: UploadPlan) => MAX_UPLOAD_BYTES[plan]
