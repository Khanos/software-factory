# Lessons Learned

- Record gate results against the commit containing the reviewed patch and verify its branch diff before publishing.
- Test an encoder that closes stdin and stays alive to verify bounded cleanup and recovery of the next queued job without manual cancellation.
- Test localized encoder errors with both empty and populated stderr.
