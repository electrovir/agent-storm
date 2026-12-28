import {type AnyDuration} from 'date-vir';
import {
    type ApiKey as ApiKeyModel,
    type KeyCostBucket,
    type KeyUsageBucket,
} from './generated/client.js';

/** Columns the database fills in, or that the sync knows without asking the service. */
export type StoredColumns = 'id' | 'createdAt' | 'updatedAt' | 'sourceId';

export type KeyUsageRow = Omit<KeyUsageBucket, StoredColumns>;

export type KeyCostRow = Omit<KeyCostBucket, StoredColumns>;

export type ProviderApiKey = Omit<ApiKeyModel, StoredColumns>;

/** Reads a service's per-key usage through its admin API. */
export type KeyUsageProvider = Readonly<{
    /** Epoch milliseconds of the oldest usage the service reports. */
    earliestStartAt: number;
    /** The longest range one {@link KeyUsageProvider.readUsage} call can cover. */
    maxWindow: Readonly<AnyDuration>;
    readApiKeys(
        params: Readonly<{
            secret: string;
            signal: AbortSignal | undefined;
        }>,
    ): Promise<ProviderApiKey[]>;
    readUsage(
        params: Readonly<{
            secret: string;
            /** Epoch milliseconds, inclusive. */
            startAt: number;
            /** Epoch milliseconds, exclusive. */
            endAt: number;
            signal: AbortSignal | undefined;
        }>,
    ): Promise<{
        usage: KeyUsageRow[];
        costs: KeyCostRow[];
        /**
         * Epoch milliseconds the service last brought its usage data up to date, when it says.
         * Usage after this is missing or partial.
         */
        dataRefreshedAt: number | undefined;
    }>;
}>;
