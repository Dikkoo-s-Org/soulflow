// Docker 客户端即使在无网络容器中也可能注入带凭据的代理地址，明确覆盖大小写两套变量。
export const offlineContainerArgs = ["--network=none", ...["HTTP", "HTTPS", "FTP", "ALL", "NO"].flatMap(protocol => [
  "-e", `${protocol}_PROXY=`, "-e", `${protocol.toLowerCase()}_proxy=`,
])];
