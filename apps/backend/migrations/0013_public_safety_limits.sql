CREATE TABLE public_request_limits (
  scope_key TEXT NOT NULL,
  window_key TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, window_key)
);

CREATE INDEX idx_public_request_limits_updated
  ON public_request_limits(updated_at);
