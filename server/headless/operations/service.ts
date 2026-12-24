// How the service is doing, for whoever looks after it. Both are about all projects, so a key
// needs a scope of its own for them.
import { defineOperation, type Operation } from '../contract.ts';
import { hideHostPaths } from '../redact.ts';
import { DEFAULT_LOG_ENTRIES, LOG_LEVELS, type LogQuery, readServiceLog } from '../service-log.ts';
import { serviceStatus } from '../service-status.ts';

export const serviceOperations: readonly Operation[] = [
  defineOperation({
    name: 'get_service_status',
    description: 'Tell whether the service is ready to work, and if not, why. Also its version, free disk space, the unfinished jobs of all projects, how many approvals and questions wait for somebody, the model providers that are set up for the built-in agent, and the limits for jobs.',
    scope: 'operate',
    access: 'library',
    mutates: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => ({ ...await serviceStatus() }),
  }),
  defineOperation<LogQuery>({
    name: 'read_service_log',
    description: 'Read the newest entries of the log of the service, the oldest of them first. An error with an errorId has its details there. Credentials and folders of the server are left out.',
    scope: 'operate',
    access: 'library',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500, description: `Most entries to return. Default ${DEFAULT_LOG_ENTRIES}.` },
        level: { enum: LOG_LEVELS, description: 'Only entries at least this serious. Default info: all of them.' },
      },
      additionalProperties: false,
    },
    async run(query) {
      return { entries: readServiceLog(query).map((entry) => ({ ...entry, message: hideHostPaths(entry.message) })) };
    },
  }),
];
