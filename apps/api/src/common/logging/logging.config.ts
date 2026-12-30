/**
 * Configuração centralizada de logging
 *
 * Controla o comportamento do LoggingInterceptor para reduzir ruído em produção.
 */
export const loggingConfig = {
  /**
   * Threshold em ms para considerar operação lenta.
   * Operações acima desse tempo serão logadas como WARNING.
   * Default: 4000ms (4 segundos)
   */
  slowOperationThresholdMs: parseInt(
    process.env.SLOW_OPERATION_THRESHOLD_MS || '4000',
    10,
  ),

  /**
   * Se true, não loga requests 200 OK que respondem rápido.
   * Apenas erros (status >= 400) e operações lentas serão logadas.
   * Default: true
   */
  skipSuccessLogs: process.env.SKIP_SUCCESS_LOGS !== 'false',

  /**
   * Rotas que são completamente ignoradas pelo logging.
   * Útil para health checks e endpoints de monitoramento.
   */
  ignoredRoutes: ['/health', '/ready', '/live', '/metrics'],
};
