import type {ManualReview, ReviewState} from 'manual-review';

/** The `ManualReview` methods the server runs in a worker thread. */
export enum ManualReviewWorkerMethod {
    Start = 'start',
    Reset = 'reset',
    Abort = 'abort',
    Submit = 'submit',
}

/** One `ManualReview` method call, with the options it takes. */
export type ManualReviewWorkerCall =
    | {
          method: ManualReviewWorkerMethod.Start;
          pr: string;
      }
    | {
          method: ManualReviewWorkerMethod.Reset;
      }
    | {
          method: ManualReviewWorkerMethod.Abort;
      }
    | {
          method: ManualReviewWorkerMethod.Submit;
          options: Parameters<ManualReview['submit']>[0];
      };

export type ManualReviewWorkerData = {
    repoDir: string;
    reviewCopiesDir: string;
    /** The PR's review copy, which may not exist until a start makes it. */
    reviewFolder: string;
    call: ManualReviewWorkerCall;
};

/** Each review state change, then the review copy's path from a start, or the call's error. */
export type ManualReviewWorkerMessage =
    | {
          state: ReviewState;
      }
    | {
          copyPath: string | undefined;
      }
    | {
          errorMessage: string;
      };
