// The unit tests never reach a model gateway, but several code paths resolve a model name before the
// (faked) call. Pin placeholder names here so the suite gives the same result with or without a
// local `.env` or exported MAIN_MODEL / CROSS_MODEL.
process.env.MAIN_MODEL = 'test-main-model';
process.env.CROSS_MODEL = 'test-cross-model';
