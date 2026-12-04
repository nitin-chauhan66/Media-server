Pod::Spec.new do |s|
  s.name           = 'LuminaBackup'
  s.version        = '1.0.0'
  s.summary        = 'Off-UI-thread media hashing and backup helpers for Lumina Photos'
  s.description    = 'Streams SHA-256 hashes on native background queues for Lumina Photos.'
  s.author         = 'Lumina Photos'
  s.homepage       = 'https://github.com/Nitin/media-server'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'UIKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
