#!/bin/sh
# Restarts the worker on the checked-out code.
set -eu
launchctl kickstart -k "gui/$(id -u)/com.secondbrain.worker"
