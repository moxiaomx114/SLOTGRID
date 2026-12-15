"""Keep the local workflow.py module from matching the unrelated workflow package hook."""

# This project ships a sibling workflow.py module. The upstream PyInstaller hook for the
# separately named third-party workflow package only copies its distribution metadata and
# fails because that unrelated distribution is not installed.
