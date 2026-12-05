"""Create only Lab's explicit companion-bridge configuration; never change global grants."""
import argparse
import json
import shutil
import uuid
from pathlib import Path


def configure(profile, powertools, companion, data_dir=None):
    for item in (profile, powertools, companion, *([data_dir] if data_dir else [])):
        if not item.is_absolute():
            raise ValueError('All configuration paths must be absolute')
    for directory, identity in ((powertools, 'agy-powertools'), (companion, 'agy-powertools-mods-native-models')):
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError('Plugins must be real installed directories')
        metadata = json.loads((directory / 'plugin.json').read_text(encoding='utf-8'))
        if metadata.get('name') != identity:
            raise ValueError('Plugin identity mismatch')
    compatibility = json.loads((powertools / 'api' / 'compatibility.json').read_text(encoding='utf-8'))
    if compatibility.get('nativeProviderApi') != 1:
        raise ValueError('Powertools Native Provider API v1 required')
    descriptor = json.loads((companion / 'native-provider.json').read_text(encoding='utf-8'))
    if descriptor.get('apiVersion') != 1:
        raise ValueError('Companion API v1 required')
    value = {'enabled': True, 'apiVersion': 1, 'powertoolsDir': str(powertools), 'companionDir': str(companion)}
    if data_dir:
        value['dataDir'] = str(data_dir)
    profile.mkdir(parents=True, exist_ok=True)
    target = profile / 'native-companions.json'
    if target.is_symlink():
        raise ValueError('Refusing linked bridge configuration')
    if target.exists():
        shutil.copy2(target, profile / ('native-companions.backup-' + uuid.uuid4().hex + '.json'))
    temporary = profile / ('native-companions.' + uuid.uuid4().hex + '.tmp')
    try:
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return target


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--profile', type=Path, required=True)
    parser.add_argument('--powertools', type=Path, required=True)
    parser.add_argument('--companion', type=Path, required=True)
    parser.add_argument('--data-dir', type=Path)
    args = parser.parse_args()
    print(configure(args.profile, args.powertools, args.companion, args.data_dir))
    print('Enable the plugins in Customizations and restart the target Lab to apply.')
