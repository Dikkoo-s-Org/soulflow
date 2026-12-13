// GitHub 交付和设备协议仍绑定 SHA-1。本机 Git 可使用两种完整对象编号。
export const gitSha1Pattern = /^[a-f0-9]{40}$/;
export const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
