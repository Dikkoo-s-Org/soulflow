// 只有领域边界主动构造的提示才能展示；外部异常不能凭消息文字获得信任。
export class TicketValidationError extends Error {}

export class QualityReviewError extends Error {}
