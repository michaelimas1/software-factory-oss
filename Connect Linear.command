#!/bin/zsh
cd "${0:A:h}"
python3 runner/connect-linear.py && launchctl kickstart "gui/$(id -u)/local.software-factory.runner"
