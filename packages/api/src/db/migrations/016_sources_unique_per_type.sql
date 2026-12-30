-- One page can hold more than one document: signal.org/legal and Publix's
-- policies page carry both the Terms and the privacy policy. Uniqueness was on
-- the URL alone, so only one of them could be stored. Make it URL + type.
-- The new rule is looser than the old one, so no existing row can break it.

ALTER TABLE policy_sources ADD CONSTRAINT policy_sources_url_type_key UNIQUE (url, policy_type);
ALTER TABLE policy_sources DROP CONSTRAINT policy_sources_url_key;
