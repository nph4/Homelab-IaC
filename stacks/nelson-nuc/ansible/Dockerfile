# Ansible control node for github.com/nph4/ansible. Replaces peco602/ansible-linux-docker, which was stuck on
# Python 3.8 and so on ansible-core 2.13 (too old for deb822_repository and for Ubuntu 26.04 hosts).
FROM python:3.15.3-slim-trixie

# ssh for managed hosts, git to pull the playbook repo cloned into /ansible
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client git \
    && rm -rf /var/lib/apt/lists/*

# The full `ansible` package, not bare ansible-core: the playbooks need ansible.posix and community.docker
RUN pip install --no-cache-dir ansible==15.1.0

# SSH library for network_cli connections (homelab-ansible's router-update.yml). A pre-release because
# 1.4.0 has no Python 3.15 wheel, and building it needs a compiler and libssh; move to 1.5.0 once it's out.
RUN pip install --no-cache-dir ansible-pylibssh==1.5.0a3

WORKDIR /ansible
