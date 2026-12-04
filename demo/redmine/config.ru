# Standard Rack entrypoint supporting optional RAILS_RELATIVE_URL_ROOT subpath mounting
# without modifying any Redmine application source code.
require_relative 'config/environment'

prefix = ENV['RAILS_RELATIVE_URL_ROOT'].to_s.strip
if !prefix.empty? && prefix != '/'
  map prefix do
    run Rails.application
  end
else
  run Rails.application
end
