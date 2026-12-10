# Skill: as_seo_brief

## Description
Creates WordPress SEO content briefs and affiliate buying guides for Average Stoner (`averagestoner.com`) aligned with Katalyst, Awin, and Dripshipper partners.

## Execution Steps
1. Call `web_fetch` on any existing `averagestoner.com` reference page or competitor URL if provided.
2. Call `rag_search` (`knowledge`) for Average Stoner affiliate programs and compliance rules.
3. Write a structured SEO brief (target keyword, H1/H2 outline, affiliate CTA slots, internal link targets) to `averagestoner/seo_brief.md` via `write_file` and summarize in chat.
