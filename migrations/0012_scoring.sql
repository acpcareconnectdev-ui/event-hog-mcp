-- Scoring: how well each person fits what the team is trying to do.
--
-- scoring_projects: the goal and its weighted criteria. The latest row for an
--   event wins; a row with no event is the team's default.
-- research: what was found about a person, with sources, so nobody (person
--   or agent) researches them twice and every score can show its evidence.
-- scores: one rating per criterion (0 to 10), the reason, an opener and how
--   sure the judge is of the person's identity. The total isn't stored: it is
--   worked out from the ratings and the current weights, so changing a weight
--   re-ranks everyone without asking the model again. Rows are never updated;
--   the latest per person is current and the rest are history.
-- outcomes: what came of it (met, meeting booked, opportunity, won, no fit),
--   so the weights can later be fitted to what actually worked.

CREATE TABLE scoring_projects (
  id                TEXT PRIMARY KEY,
  event_instance_id TEXT,
  goal              TEXT NOT NULL,
  criteria_json     TEXT NOT NULL,   -- [{"name","weight","description"}]
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX scoring_projects_event ON scoring_projects(event_instance_id, created_at);

CREATE TABLE research (
  id                  TEXT PRIMARY KEY,
  person_id           TEXT NOT NULL,
  event_instance_id   TEXT,
  summary             TEXT NOT NULL,
  facts_json          TEXT NOT NULL DEFAULT '[]',   -- [{"text","source"}]
  identity_confidence TEXT NOT NULL DEFAULT 'medium' CHECK (identity_confidence IN ('high', 'medium', 'low')),
  researched_by       TEXT NOT NULL,
  researched_at       TEXT NOT NULL
);
CREATE INDEX research_person ON research(person_id, researched_at);
CREATE INDEX research_event ON research(event_instance_id);

CREATE TABLE scores (
  id                TEXT PRIMARY KEY,
  person_id         TEXT NOT NULL,
  event_instance_id TEXT,
  project_id        TEXT NOT NULL,
  ratings_json      TEXT NOT NULL,   -- {"<criterion name>": 0..10}
  reason            TEXT NOT NULL,
  opener            TEXT,
  role              TEXT,            -- buyer, champion, partner, referral
  confidence        TEXT NOT NULL DEFAULT 'medium' CHECK (confidence IN ('high', 'medium', 'low')),
  judge             TEXT NOT NULL,   -- "agent:<name>" or the model id
  scored_at         TEXT NOT NULL
);
CREATE INDEX scores_person ON scores(person_id, scored_at);
CREATE INDEX scores_event ON scores(event_instance_id, scored_at);

CREATE TABLE outcomes (
  id                TEXT PRIMARY KEY,
  person_id         TEXT NOT NULL,
  event_instance_id TEXT,
  outcome           TEXT NOT NULL CHECK (outcome IN ('met', 'meeting_booked', 'opportunity', 'won', 'no_fit')),
  note              TEXT,
  recorded_by       TEXT NOT NULL,
  recorded_at       TEXT NOT NULL
);
CREATE INDEX outcomes_person ON outcomes(person_id);
