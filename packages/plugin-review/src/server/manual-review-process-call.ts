import type {ManualReview, ReviewState} from 'manual-review';

/** The `ManualReview` methods the server runs in a child process. */
export enum ManualReviewProcessMethod {
    Start = 'start',
    Reset = 'reset',
    Abort = 'abort',
    Submit = 'submit',
}

/** One `ManualReview` method call, with the options it takes. */
export type ManualReviewProcessCall =
    | {
          method: ManualReviewProcessMethod.Start;
          pr: string;
      }
    | {
          method: ManualReviewProcessMethod.Reset;
      }
    | {
          method: ManualReviewProcessMethod.Abort;
      }
    | {
          method: ManualReviewProcessMethod.Submit;
          options: Parameters<ManualReview['submit']>[0];
      };

/** What the server sends the process to start it. */
export type ManualReviewProcessData = {
    repoDir: string;
    reviewCopiesDir: string;
    /** The PR's review copy, which may not exist until a start makes it. */
    reviewFolder: string;
    call: ManualReviewProcessCall;
};

/** Each review state change, then the review copy's path from a start, or the call's error. */
export type ManualReviewProcessMessage =
    | {
          state: ReviewState;
      }
    | {
          copyPath: string | undefined;
      }
    | {
          errorMessage: string;
      };
