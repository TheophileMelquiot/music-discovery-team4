-- Use UTC epoch milliseconds for a specific checkpoint. Defaults cover all events.
SET @from_ms = 0;
SET @until_ms = 9999999999999;

-- How many study participants opened recommendations, and how did they react?
SELECT COUNT(DISTINCT CASE WHEN event_type = 'impression' THEN profile_id END) AS participants,
       COUNT(DISTINCT CASE WHEN event_type = 'impression' THEN session_key END) AS sessions,
       COUNT(CASE WHEN event_type = 'impression' THEN 1 END) AS impressions,
       COUNT(CASE WHEN event_type = 'like' THEN 1 END) AS likes,
       COUNT(CASE WHEN event_type = 'dislike' THEN 1 END) AS dislikes,
       COUNT(CASE WHEN event_type = 'skip' THEN 1 END) AS skips
FROM tracking_events
WHERE occurred_ms >= @from_ms AND occurred_ms < @until_ms;

-- How long after the first impression did each session reach its first like?
-- A NULL duration identifies a session with impressions and no subsequent like.
WITH first_impressions AS (
    SELECT profile_id, session_key, MIN(occurred_ms) AS first_impression_ms
    FROM tracking_events
    WHERE event_type = 'impression' AND occurred_ms >= @from_ms AND occurred_ms < @until_ms
    GROUP BY profile_id, session_key
)
SELECT started.profile_id, started.session_key, started.first_impression_ms,
       MIN(vote.occurred_ms) AS first_like_ms,
       (MIN(vote.occurred_ms) - started.first_impression_ms) / 1000.0 AS seconds_to_first_like
FROM first_impressions AS started
LEFT JOIN tracking_events AS vote
    ON vote.profile_id = started.profile_id AND vote.session_key = started.session_key
    AND vote.event_type = 'like' AND vote.occurred_ms >= started.first_impression_ms
    AND vote.occurred_ms < @until_ms
GROUP BY started.profile_id, started.session_key, started.first_impression_ms
ORDER BY started.first_impression_ms, started.session_key;

-- How many recommendations were shown or liked at each setting, and which pool supplied them?
SELECT exploration_level, requested_pool, actual_pool,
       COUNT(CASE WHEN event_type = 'impression' THEN 1 END) AS impressions,
       COUNT(CASE WHEN event_type = 'like' THEN 1 END) AS likes
FROM tracking_events
WHERE event_type IN ('impression', 'like') AND occurred_ms >= @from_ms AND occurred_ms < @until_ms
GROUP BY exploration_level, requested_pool, actual_pool
ORDER BY exploration_level, requested_pool, actual_pool;

-- What happened for one participant, in order? Replace NULL with their study ID.
SET @participant = NULL;
SELECT session_key, occurred_ms, event_type, track_id, exploration_level, requested_pool, actual_pool, app_version
FROM tracking_events
WHERE profile_id = @participant AND occurred_ms >= @from_ms AND occurred_ms < @until_ms
ORDER BY occurred_ms, event_id;
